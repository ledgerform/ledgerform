// Ledger -> CGT events (acquisitions / disposals per token) for an individual's PERSONAL wallets. Pure given its inputs.
// Treatment (v1; perps and fee points to be confirmed by an adviser, see report):
//  - swap / dca_fill: disposal of the token(s) given; proceeds = market value of what was received, less the wallet's
//    network fee (incidental cost of disposal); the token received is acquired at its market value.
//  - perps_open / perps_collateral(out): collateral moves into the position (not a disposal; stays in the pool).
//  - perps_tpsl / perps_limit_place / dca_deposit: escrow or rent (not a disposal). perps_request_cancel: escrow back;
//    any excess over open requests is a rent refund that belongs to the last close (extra proceeds + SOL acquired).
//  - perps_close: disposal of all collateral posted since the previous close; proceeds = market value of everything
//    received in the close, less the wallet's fee; the tokens received are acquired at market value.
//  - network fee paid by the wallet: disposal of that SOL at market value (spending crypto).
//  - transfers between own wallets / exchange deposits and withdrawals: not disposals.
//  - manual acquisition (exchange or other off-chain purchase): acquisition at its recorded GBP cost. Manual "other" negative amounts
//    (exchange withdrawal fees paid in the token): disposal at market value.
import type { Acq, Disp, Token } from "./cgt.js";

export interface TxRow {
  signature: string; wallet: string; label: string; type: string; blockTime: number; feeLamports: number; walletPaidFee: boolean;
  legs: { symbol: string; deltaRaw: bigint; gbp: number | null }[];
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

export function buildEvents(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt): { events: Event[]; warnings: string[] } {
  const warnings: string[] = [];
  const events: Event[] = [];
  const collateral = new Map<string, number>();       // wallet -> SOL base units posted to open positions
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
      } else if (raw < 0) {
        const p = priceAt(t, m.ts);
        if (!p) { warnings.push(`manual ${m.id}: no GBP price at ${new Date(m.ts * 1000).toISOString()}`); continue; }
        ev.priceSource = p.source;
        ev.disps.push({ id: `${ev.id}:d`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: -raw, proceeds: units(t, -raw) * p.gbp });
        ev.kind = "exchange_fee";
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
    for (const l of tx.legs) { const t = tokenOf(l.symbol); if (t) delta.set(t, (delta.get(t) ?? 0) + Number(l.deltaRaw)); }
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
        const sol = delta.get("SOL") ?? 0;
        collateral.set(tx.wallet, (collateral.get(tx.wallet) ?? 0) - sol);   // out (negative delta) adds collateral
        ev.note = `collateral ${sol < 0 ? "posted" : "withdrawn"} ${units("SOL", Math.abs(sol))} SOL (not a disposal)`;
        break;
      }
      case "perps_tpsl": case "perps_limit_place": case "dca_deposit": {
        const sol = delta.get("SOL") ?? 0;
        if (tx.type !== "dca_deposit") requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - sol);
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
            lc.disps.forEach((d) => { d.proceeds += gbp * (d.qty / lc.disps.reduce((s, x) => s + x.qty, 0)); });
            lc.acqs.push({ id: `${lc.id}:r${lc.acqs.length}`, eventId: lc.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: extra, cost: gbp });
            ev.note = `rent refund ${units("SOL", extra)} SOL, added to the proceeds of ${lc.id}`;
          } else {
            collateral.set(tx.wallet, (collateral.get(tx.wallet) ?? 0) - extra);   // refund before any close: escrow back
            ev.note = `rent refund ${units("SOL", extra)} SOL before close (escrow back)`;
          }
        } else ev.note = "request escrow returned (not a disposal)";
        break;
      }
      case "perps_close": {
        const posted = collateral.get(tx.wallet) ?? 0;
        if (posted <= 0) warnings.push(`${tx.signature.slice(0, 8)}: perps_close with no posted collateral`);
        // SOL coming back in the close first settles open request escrow (TP/SL / request rent); only the rest is proceeds.
        const solIn = Math.max(0, delta.get("SOL") ?? 0);
        const settle = Math.min(requests.get(tx.wallet) ?? 0, solIn);
        if (settle > 0) { requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - settle); delta.set("SOL", (delta.get("SOL") ?? 0) - settle); }
        const rec = received();
        const totalRec = rec.reduce((s, r) => s + r.gbp, 0);
        if (posted > 0) ev.disps.push({ id: `${ev.id}:d0`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: posted, proceeds: totalRec - feeGbp });
        addAcqs(rec);
        collateral.set(tx.wallet, 0);
        lastClose.set(tx.wallet, ev);
        ev.note = `position closed: collateral ${units("SOL", posted)} SOL; received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ") || "nothing"}`;
        break;
      }
      case "unknown":
        warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: unknown transaction, not pooled`);
        break;
      default:
        ev.note = `${tx.type} (not a disposal)`;
    }
    if (fee && solP) ev.disps.push({ id: `${ev.id}:fee`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: fee, proceeds: feeGbp });
    events.push(ev);
  }
  return { events, warnings };
}
