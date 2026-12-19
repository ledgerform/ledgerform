// Ledger -> CGT events (acquisitions / disposals per token) for an individual's PERSONAL wallets. Pure given its inputs.
// Treatment (v1; perps and fee points to be confirmed by an adviser, see report):
//  - swap / dca_fill: disposal of the token(s) given; proceeds = market value of what was received, less the wallet's
//    network fee (incidental cost of disposal); the token received is acquired at its market value.
//  - perps_open / perps_collateral: collateral in ANY pooled token moves into the position (not a disposal; stays in
//    the pool); a collateral withdrawal returns it.
//  - perps_tpsl / perps_limit_place / dca_deposit: escrow or rent (not a disposal). perps_request_cancel: escrow back;
//    any excess over open requests is a rent refund that belongs to the last close (extra proceeds + SOL acquired).
//  - perps_close: disposal of all collateral posted since the previous close, per token (v1 assumption for adviser
//    review: the collateral token is disposed of at close); proceeds = market value of everything
//    received in the close, less the wallet's fee; the tokens received are acquired at market value.
//  - network fee paid by the wallet: disposal of that SOL at market value (spending crypto).
//  - transfers between own wallets / exchange deposits and withdrawals: not disposals.
//  - DCA order escrows are synced as sub-accounts: each fill INSIDE the escrow is a dated disposal of the input and
//    acquisition of the output (output kept in the escrow, or delivered to the wallet in the same transaction);
//    funding the escrow and withdrawing from it are own-account transfers (no event, nothing counted twice).
//  - manual acquisition (exchange or other off-chain purchase): acquisition at its recorded GBP cost. Manual "other" negative amounts
//    (exchange withdrawal fees paid in the token): disposal at market value.
import type { Acq, Disp, Token } from "./cgt.js";

export interface TxRow {
  signature: string; wallet: string; label: string; type: string; blockTime: number; feeLamports: number; walletPaidFee: boolean;
  legs: { symbol: string; deltaRaw: bigint; gbp: number | null }[];
  /** Set for rows of an escrow sub-account (e.g. a DCA order escrow): the owning wallet's address. */
  escrowOf?: string;
}
export interface ManualRow { id: string; kind: string; ts: number; asset: string; amount: string; costGbp: number | null; location: string }
export interface Event {
  id: string; ts: number; date: string; wallet: string; kind: string; signature?: string; note: string; priceSource: string;
  acqs: Acq[]; disps: Disp[];
}
export type PriceAt = (token: Token, ts: number) => { gbp: number; source: string } | null;

export const DECIMALS: Record<Token, number> = { SOL: 9, USDC: 6 };
const tokenOf = (s: string): Token | null => (s === "SOL" || s === "wSOL" ? "SOL" : s === "USDC" ? "USDC" : null);
export const ukDate = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const units = (t: Token, raw: number) => raw / 10 ** DECIMALS[t];

export interface BuildResult {
  events: Event[]; warnings: string[];
  errors: string[];                       // must not pass unnoticed: unmatched closes, unpooled tokens, bad withdrawals
  holdings: Map<Token, number>;           // independent count of everything owned (wallets + custodial + escrow/collateral)
}

export function buildEvents(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt): BuildResult {
  const warnings: string[] = [], errors: string[] = [];
  const events: Event[] = [];
  const collateral = new Map<string, Map<Token, number>>();   // wallet -> token -> base units posted to open positions
  const walletNet = new Map<Token, number>(), custodial = new Map<Token, number>(), dcaEscrow = new Map<Token, number>();
  const bump = (m: Map<Token, number>, t: Token, v: number) => m.set(t, (m.get(t) ?? 0) + v);
  const coll = (w: string) => collateral.get(w) ?? collateral.set(w, new Map()).get(w)!;
  const requests = new Map<string, number>();         // wallet -> SOL base units in request escrow / rent
  const lastClose = new Map<string, Event>();         // wallet -> last perps_close event
  let seq = 0;

  const unitPrice = (t: Token, ts: number, legs: TxRow["legs"]): { gbp: number; source: string } | null => {
    for (const l of legs) {
      const lt = tokenOf(l.symbol);
      if (lt === t && l.gbp !== null && l.deltaRaw !== 0n && Math.abs(l.gbp) >= 0.01)
        return { gbp: Math.abs(l.gbp) / Math.abs(units(t, Number(l.deltaRaw))), source: "ledger movement value (Coinbase 1m)" };
    }
    return priceAt(t, ts);
  };

  const escBySig = new Map<string, TxRow[]>();
  for (const t of txs) if (t.escrowOf) (escBySig.get(t.signature) ?? escBySig.set(t.signature, []).get(t.signature)!).push(t);
  const parentBySig = new Map<string, TxRow[]>();
  for (const t of txs) if (!t.escrowOf) (parentBySig.get(t.signature) ?? parentBySig.set(t.signature, []).get(t.signature)!).push(t);
  const escDelta = (sig: string) => { const m = new Map<Token, number>();
    for (const r of escBySig.get(sig) ?? []) for (const l of r.legs) { const t = tokenOf(l.symbol); if (t) m.set(t, (m.get(t) ?? 0) + Number(l.deltaRaw)); }
    return m; };

  type Item = { ts: number; tx?: TxRow; m?: ManualRow };
  const items: Item[] = [...txs.map((tx) => ({ ts: tx.blockTime, tx })), ...manual.map((m) => ({ ts: m.ts, m }))].sort((a, b) => a.ts - b.ts);

  for (const it of items) {
    if (it.m) {
      const m = it.m, t = tokenOf(m.asset);
      if (m.asset === "GBP") continue;   // fiat-only records (e.g. a card/deposit fee) are not cryptoasset events
      if (!t) { warnings.push(`manual ${m.id}: asset ${m.asset} not pooled`); continue; }
      const raw = Math.round(Number(m.amount) * 10 ** DECIMALS[t]);
      const ev: Event = { id: `M-${m.id}`, ts: m.ts, date: ukDate(m.ts), wallet: "CUSTODIAL", kind: `manual_${m.kind}`, note: `${m.location}`, priceSource: "recorded cost", acqs: [], disps: [] };
      if (m.kind === "acquisition" && raw > 0) {
        if (m.costGbp === null) { warnings.push(`manual ${m.id}: acquisition without cost`); continue; }
        ev.acqs.push({ id: `${ev.id}:a`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: raw, cost: m.costGbp });
        bump(custodial, t, raw);
      } else if (raw < 0) {
        const p = priceAt(t, m.ts);
        if (!p) { warnings.push(`manual ${m.id}: no GBP price at ${new Date(m.ts * 1000).toISOString()}`); continue; }
        ev.priceSource = p.source;
        ev.disps.push({ id: `${ev.id}:d`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: -raw, proceeds: units(t, -raw) * p.gbp });
        ev.kind = "exchange_fee";
        bump(custodial, t, raw);
      } else continue;
      events.push(ev);
      continue;
    }
    const tx = it.tx!;
    const ev: Event = { id: `T-${tx.signature.slice(0, 8)}-${tx.label}-${seq++}`, ts: tx.blockTime, date: ukDate(tx.blockTime), wallet: tx.label,
      kind: tx.type, signature: tx.signature, note: "", priceSource: "", acqs: [], disps: [] };
    // trade deltas: SOL excludes the network fee the wallet paid
    const fee = tx.walletPaidFee ? tx.feeLamports : 0;
    const delta = new Map<Token, number>();
    for (const l of tx.legs) {
      const t = tokenOf(l.symbol);
      if (!t) { if (l.deltaRaw !== 0n) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: token ${l.symbol} moved but is not pooled`); continue; }
      delta.set(t, (delta.get(t) ?? 0) + Number(l.deltaRaw));
      bump(walletNet, t, Number(l.deltaRaw));
    }
    // custody moves between the owner's exchange accounts and wallets are not disposals: mirror them in custodial holdings
    if (tx.type === "deposit_from_exchange") for (const [t, raw] of delta) if (raw > 0) bump(custodial, t, -raw);
    if (tx.type === "withdraw_to_exchange") for (const [t, raw] of delta) if (raw < 0) bump(custodial, t, -raw);
    if (fee) delta.set("SOL", (delta.get("SOL") ?? 0) + fee);
    const solP = unitPrice("SOL", tx.blockTime, tx.legs);
    const feeGbp = fee && solP ? units("SOL", fee) * solP.gbp : 0;
    if (fee && !solP) warnings.push(`${tx.signature.slice(0, 8)}: no SOL price for the fee`);
    if (solP) ev.priceSource = solP.source;

    const received = (): { t: Token; raw: number; gbp: number }[] => {
      const out: { t: Token; raw: number; gbp: number }[] = [];
      for (const [t, raw] of delta) if (raw > 0) {
        const p = unitPrice(t, tx.blockTime, tx.legs);
        if (!p) { warnings.push(`${tx.signature.slice(0, 8)}: no ${t} price`); continue; }
        out.push({ t, raw, gbp: units(t, raw) * p.gbp });
      }
      return out;
    };
    const addAcqs = (rs: { t: Token; raw: number; gbp: number }[]) =>
      rs.forEach((r, i) => ev.acqs.push({ id: `${ev.id}:a${i}`, eventId: ev.id, token: r.t, ts: tx.blockTime, date: ev.date, qty: r.raw, cost: r.gbp }));

    if (tx.type === "dca_fill" && tx.escrowOf) {
      // fill inside a synced escrow: input given up by the escrow; output into the escrow and/or the owning wallet
      const recv = new Map<Token, number>();
      for (const [t, raw] of delta) if (raw > 0) recv.set(t, (recv.get(t) ?? 0) + raw);
      const allLegs = [...tx.legs];
      for (const pr of parentBySig.get(tx.signature) ?? []) if (pr.wallet === tx.escrowOf) {
        for (const l of pr.legs) { const t = tokenOf(l.symbol); if (t && l.deltaRaw > 0n) { recv.set(t, (recv.get(t) ?? 0) + Number(l.deltaRaw)); allLegs.push(l); } }
      }
      const rec: { t: Token; raw: number; gbp: number }[] = [];
      for (const [t, raw] of recv) {
        const p = unitPrice(t, tx.blockTime, allLegs);
        if (!p) { errors.push(`${tx.signature.slice(0, 8)}: no ${t} price for an escrow fill`); continue; }
        rec.push({ t, raw, gbp: units(t, raw) * p.gbp });
      }
      const given = [...delta].filter(([, raw]) => raw < 0).map(([t, raw]) => ({ t, raw: -raw, mv: (unitPrice(t, tx.blockTime, allLegs)?.gbp ?? 0) * units(t, -raw) }));
      if (!given.length || !rec.length) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: escrow fill without both an input and an output`);
      const totalRec = rec.reduce((s2, r) => s2 + r.gbp, 0), totalMv = given.reduce((s2, g) => s2 + g.mv, 0) || 1;
      given.forEach((g, k) => ev.disps.push({ id: `${ev.id}:d${k}`, eventId: ev.id, token: g.t, ts: tx.blockTime, date: ev.date, qty: g.raw, proceeds: totalRec * (g.mv / totalMv) }));
      addAcqs(rec);
      ev.note = `escrow fill: gave ${given.map((g) => `${units(g.t, g.raw)} ${g.t}`).join(" + ")}, received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ")}`;
      events.push(ev);
      continue;
    }

    switch (tx.type) {
      case "swap": case "dca_fill": {
        const rec = received();
        const given = [...delta].filter(([, raw]) => raw < 0).map(([t, raw]) => ({ t, raw: -raw, mv: (unitPrice(t, tx.blockTime, tx.legs)?.gbp ?? 0) * units(t, -raw) }));
        const totalRec = rec.reduce((s, r) => s + r.gbp, 0), totalMv = given.reduce((s, g) => s + g.mv, 0) || 1;
        given.forEach((g, i) => ev.disps.push({ id: `${ev.id}:d${i}`, eventId: ev.id, token: g.t, ts: tx.blockTime, date: ev.date, qty: g.raw,
          proceeds: (totalRec - feeGbp) * (g.mv / totalMv) }));
        addAcqs(rec);
        ev.note = `swap: gave ${given.map((g) => `${units(g.t, g.raw)} ${g.t}`).join(" + ")}, received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ")}`;
        break;
      }
      case "perps_open": case "perps_collateral": {
        const c = coll(tx.wallet), parts: string[] = [];
        for (const [t, raw] of delta) {
          if (raw < 0) { c.set(t, (c.get(t) ?? 0) - raw); parts.push(`posted ${units(t, -raw)} ${t}`); }
          else if (raw > 0) {
            const posted = c.get(t) ?? 0, back = Math.min(posted, raw);
            c.set(t, posted - back); parts.push(`withdrawn ${units(t, back)} ${t}`);
            if (raw > back) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: collateral withdrawal of ${units(t, raw)} ${t} exceeds posted ${units(t, posted)}`);
          }
        }
        ev.note = `collateral ${parts.join(", ") || "unchanged"} (not a disposal)`;
        break;
      }
      case "perps_tpsl": case "perps_limit_place": case "dca_deposit": {
        const sol = delta.get("SOL") ?? 0;
        if (tx.type !== "dca_deposit") requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - sol);
        else {
          // what left the wallet minus what the synced escrow sub-account received = held in escrow-owned accounts (rent)
          const e = escDelta(tx.signature);
          for (const t of new Set<Token>([...delta.keys(), ...e.keys()])) bump(dcaEscrow, t, -(delta.get(t) ?? 0) - (e.get(t) ?? 0));
        }
        ev.note = `escrow/rent ${tx.type} (not a disposal)`;
        break;
      }
      case "perps_request_cancel": {
        const sol = delta.get("SOL") ?? 0;
        const open = requests.get(tx.wallet) ?? 0;
        const back = Math.min(open, sol);
        requests.set(tx.wallet, open - back);
        const extra = sol - back;
        if (extra > 0) {
          const lc = lastClose.get(tx.wallet);
          const p = unitPrice("SOL", tx.blockTime, tx.legs);
          if (lc && p) {                                     // rent refund belonging to the last closed position
            const gbp = units("SOL", extra) * p.gbp;
            // spread over the close's main disposals by their proceeds (never by quantity: tokens have different units)
            const main = lc.disps.filter((d) => !d.id.endsWith(":fee"));
            const tgt = main.length ? main : lc.disps, tot = tgt.reduce((s, x) => s + Math.max(0, x.proceeds), 0);
            tgt.forEach((d) => { d.proceeds += tot > 0 ? gbp * (Math.max(0, d.proceeds) / tot) : gbp / tgt.length; });
            lc.acqs.push({ id: `${lc.id}:r${lc.acqs.length}`, eventId: lc.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: extra, cost: gbp });
            ev.note = `rent refund ${units("SOL", extra)} SOL, added to the proceeds of ${lc.id}`;
          } else {
            const c = coll(tx.wallet); c.set("SOL", (c.get("SOL") ?? 0) - extra);   // refund before any close: escrow back
            ev.note = `rent refund ${units("SOL", extra)} SOL before close (escrow back)`;
          }
        } else ev.note = "request escrow returned (not a disposal)";
        break;
      }
      case "perps_close": {
        const c = coll(tx.wallet);
        const posted = [...c].filter(([, q]) => q > 0);
        if (!posted.length) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: perps_close with no matched collateral (partial close, missing open, or unsupported pattern) - nothing disposed`);
        // SOL coming back in the close first settles open request escrow (TP/SL / request rent); only the rest is proceeds.
        const solIn = Math.max(0, delta.get("SOL") ?? 0);
        const settle = Math.min(requests.get(tx.wallet) ?? 0, solIn);
        if (settle > 0) { requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - settle); delta.set("SOL", (delta.get("SOL") ?? 0) - settle); }
        const rec = received();
        const totalRec = rec.reduce((s, r) => s + r.gbp, 0);
        // proceeds split across the collateral tokens by their market value at the close
        const mv = posted.map(([t, q]) => ({ t, q, v: (unitPrice(t, tx.blockTime, tx.legs)?.gbp ?? NaN) * units(t, q) }));
        if (mv.some((m) => Number.isNaN(m.v))) errors.push(`${tx.signature.slice(0, 8)}: no GBP price for a collateral token at close`);
        const totalMv = mv.reduce((s, m) => s + (Number.isNaN(m.v) ? 0 : m.v), 0);
        mv.forEach((m, k) => ev.disps.push({ id: `${ev.id}:d${k}`, eventId: ev.id, token: m.t, ts: tx.blockTime, date: ev.date, qty: m.q,
          proceeds: (totalRec - feeGbp) * (totalMv > 0 && !Number.isNaN(m.v) ? m.v / totalMv : 1 / mv.length) }));
        addAcqs(rec);
        collateral.set(tx.wallet, new Map());
        lastClose.set(tx.wallet, ev);
        ev.note = `position closed: collateral ${posted.map(([t, q]) => `${units(t, q)} ${t}`).join(" + ") || "none"}; received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ") || "nothing"}`;
        break;
      }
      case "escrow_fund": case "escrow_return":
        ev.note = `${tx.type} (own-account transfer, not a disposal)`;
        break;
      case "dca_withdraw": {
        const e = escBySig.get(tx.signature) ?? [];
        if (e.some((r) => r.type === "dca_fill")) { ev.note = "output of an escrow fill (recorded on the escrow)"; break; }
        if (e.length) {   // withdrawal / cancel / close from a synced escrow: rent coming back leaves the escrow bucket
          const ed = escDelta(tx.signature);
          for (const t of new Set<Token>([...delta.keys(), ...ed.keys()])) bump(dcaEscrow, t, -(delta.get(t) ?? 0) - (ed.get(t) ?? 0));
        }
        ev.note = "dca_withdraw (own-account transfer, not a disposal)";
        break;
      }
      case "unknown":
        if (tx.escrowOf) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: unrecognised escrow transaction (not a fill, funding or withdrawal)`);
        else warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: unknown transaction, not pooled`);
        break;
      default:
        ev.note = `${tx.type} (not a disposal)`;
    }
    if (fee && solP) ev.disps.push({ id: `${ev.id}:fee`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: fee, proceeds: feeGbp });
    events.push(ev);
  }
  // everything owned = wallet balances + custodial balances + amounts parked in positions / requests / DCA escrow
  const holdings = new Map<Token, number>();
  for (const t of ["SOL", "USDC"] as Token[]) {
    let h = (walletNet.get(t) ?? 0) + (custodial.get(t) ?? 0) + (dcaEscrow.get(t) ?? 0);
    for (const c of collateral.values()) h += c.get(t) ?? 0;
    if (t === "SOL") for (const r of requests.values()) h += r;
    holdings.set(t, h);
  }
  return { events, warnings, errors, holdings };
}
