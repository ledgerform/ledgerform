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
//  - sponsored swap (ledger/sponsor.ts links loan + swap + repayment): the SOL loan is not income and not a disposal,
//    and repaying it is not a disposal either. The sponsor's fee is a small SOL disposal at market value AND an
//    incidental cost of the swap (deducted from its proceeds); rent returned in the repayment is SOL acquired at market
//    value and added to the swap's proceeds. Both are booked on the swap event (treatment to be confirmed by an adviser).
//  - incomplete valuation: if any part of a swap, DCA fill or perps close cannot be valued (a token that is not pooled
//    moved, or no price within 10 minutes of the transaction), NOTHING is booked for it (no gain or loss, no acquisition),
//    an ERROR is raised and the event is marked "incomplete: needs review". A real value of zero (a liquidation: nothing
//    comes back) is not incomplete. A token that only passes through a swap and nets to zero is not a part of it.
//    Xero holds back that event's journal and every later one in the same token (xero/event-journals.ts heldEvents).
//  - manual acquisition (exchange or other off-chain purchase): acquisition at its recorded GBP cost. Manual "other" negative amounts
//    (exchange withdrawal fees paid in the token): disposal at market value; no price within 10 minutes -> incomplete.
//    POL is never given a market price (not the USDC price): its GBP value is recorded on the entry, else incomplete.
//  - network fee paid by the wallet that cannot be valued: the event is incomplete, whatever its type.
import { type Acq, type Disp, type Token, TOKENS } from "./cgt.js";
import type { SponsorLink } from "../ledger/classify.js";

export interface TxRow {
  signature: string; wallet: string; label: string; type: string; blockTime: number; feeLamports: number; walletPaidFee: boolean;
  legs: { symbol: string; deltaRaw: bigint; gbp: number | null; priceSource?: string }[];
  /** Set for rows of an escrow sub-account (e.g. a DCA order escrow): the owning wallet's address. */
  escrowOf?: string;
  /** Set on the rows of a linked sponsored swap (loan, swap, repayment). */
  link?: SponsorLink;
}
export interface ManualRow { id: string; kind: string; ts: number; asset: string; amount: string; costGbp: number | null; location: string; considerationGbp?: number | null; reference?: string | null }
export interface Event {
  id: string; ts: number; date: string; wallet: string; kind: string; signature?: string; note: string; priceSource: string;
  acqs: Acq[]; disps: Disp[];
  /** Set when part of the event could not be valued: nothing was booked for it. tokens = every token it moved. */
  incomplete?: { reason: string; tokens: string[] };
}
export type PriceAt = (token: Token, ts: number) => { gbp: number; source: string } | null;

export const DECIMALS: Record<Token, number> = { SOL: 9, USDC: 6, POL: 8 };   // POL: 8 internal decimals (manual entries only)
const tokenOf = (s: string): Token | null => (s === "SOL" || s === "wSOL" ? "SOL" : s === "USDC" ? "USDC" : s === "POL" ? "POL" : null);
export const ukDate = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const units = (t: Token, raw: number) => raw / 10 ** DECIMALS[t];

export interface BuildResult {
  events: Event[]; warnings: string[];
  errors: string[];                       // must not pass unnoticed: unmatched closes, unpooled tokens, bad withdrawals
  holdings: Map<Token, number>;           // independent count of everything owned (wallets + custodial + escrow/collateral)
  /** Stock-perp settlements (non-crypto derivatives): reported, not treated as crypto gains. */
  stockPerps: StockPerp[];
  /** Unknown transactions on the accepted list that moved nothing: listed as accepted, not warnings. */
  accepted: string[];
}
export interface StockPerp { eventId: string; date: string; wallet: string; signature: string; postedGbp: number; receivedGbp: number; pnlGbp: number; note: string }
export const STOCK_PERP_FLAG = "non-crypto derivative: separate treatment, adviser to confirm";

export function buildEvents(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt, opts: { stockPerps?: Set<string>; accepted?: Map<string, string> } = {}): BuildResult {
  const accepted: string[] = [];
  const warnings: string[] = [], errors: string[] = [];
  const stockPerps: StockPerp[] = [];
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
        return { gbp: Math.abs(l.gbp) / Math.abs(units(t, Number(l.deltaRaw))), source: l.priceSource ?? "ledger movement value" };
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

  // sponsored swaps: the rows of each link, by signature + wallet
  const bySigWallet = new Map<string, TxRow>();
  for (const t of txs) bySigWallet.set(`${t.signature}|${t.wallet}`, t);
  const linked = (tx: TxRow, sig: string | undefined, type: string) => {
    const r = sig ? bySigWallet.get(`${sig}|${tx.wallet}`) : undefined;
    return r && r.type === type && r.link?.swap === tx.link?.swap ? r : undefined;
  };

  type Item = { ts: number; tx?: TxRow; m?: ManualRow };
  const items: Item[] = [...txs.map((tx) => ({ ts: tx.blockTime, tx })), ...manual.map((m) => ({ ts: m.ts, m }))].sort((a, b) => a.ts - b.ts);

  for (const it of items) {
    if (it.m) {
      const m = it.m, t = tokenOf(m.asset);
      if (m.asset === "GBP") continue;   // fiat-only records (e.g. a card/deposit fee) are not cryptoasset events
      if (!t) { warnings.push(`manual ${m.id}: asset ${m.asset} not pooled`); continue; }
      const raw = Math.round(Number(m.amount) * 10 ** DECIMALS[t]);
      // a manual swap is two entries (swap_out = disposal with proceeds, swap_in = acquisition at cost) sharing a reference:
      // they form ONE event, so the journal shows the trade (Dr token in, Cr token out, gain/loss) rather than a funding line
      const swapKey = (m.kind === "swap_out" || m.kind === "swap_in") && m.reference ? `S-${m.reference}` : null;
      /** An entry that cannot be booked is HELD (an ERROR; it and later events in its coin wait), not skipped: the coin
       *  still moved. A manual swap is one event, so both its legs are held together. */
      const holdManual = (reason: string) => {
        const id = swapKey ?? `M-${m.id}`, e0 = events.find((e) => e.id === id);
        const hev: Event = e0 ?? { id, ts: m.ts, date: ukDate(m.ts), wallet: "CUSTODIAL", kind: swapKey ? "manual_swap" : `manual_${m.kind}`, note: "", priceSource: "", acqs: [], disps: [] };
        const tokens = new Set<string>([...(hev.incomplete?.tokens ?? []), ...hev.acqs.map((a) => a.token), ...hev.disps.map((d) => d.token), t]);
        hev.acqs = []; hev.disps = [];
        hev.incomplete = { reason: hev.incomplete ? `${hev.incomplete.reason}; ${reason}` : reason, tokens: [...tokens] };
        hev.note = `incomplete: needs review - ${hev.incomplete.reason}; no gain or loss booked`;
        bump(custodial, t, raw);
        if (!e0) events.push(hev);
        errors.push(`manual ${m.id}: ${m.kind} incomplete: needs review - ${reason}; no gain or loss booked`);
      };
      if ((m.kind === "swap_out" || m.kind === "swap_in") && !swapKey) { holdManual(`${m.kind} without a reference linking its other leg`); continue; }
      const existing = swapKey ? events.find((e) => e.id === swapKey) : undefined;
      if (existing?.incomplete) {           // the other leg of a held manual swap: held with it
        existing.incomplete.tokens = [...new Set([...existing.incomplete.tokens, t])];
        bump(custodial, t, raw);
        continue;
      }
      const ev: Event = existing ?? { id: swapKey ?? `M-${m.id}`, ts: m.ts, date: ukDate(m.ts), wallet: "CUSTODIAL", kind: swapKey ? "manual_swap" : `manual_${m.kind}`,
        note: `${m.location}`, priceSource: "recorded cost", acqs: [], disps: [] };
      if (m.kind === "swap_in" && raw > 0) {
        if (m.costGbp === null) { holdManual("swap_in without cost"); continue; }
        ev.acqs.push({ id: `${ev.id}:a${ev.acqs.length}`, eventId: ev.id, token: t, ts: m.ts, date: ukDate(m.ts), qty: raw, cost: m.costGbp });
        bump(custodial, t, raw);
        if (!existing) events.push(ev);
        continue;
      }
      if (m.kind === "swap_out" && raw < 0) {
        if (m.considerationGbp == null) { holdManual("swap_out without proceeds (consideration_gbp)"); continue; }
        ev.disps.push({ id: `${ev.id}:d${ev.disps.length}`, eventId: ev.id, token: t, ts: m.ts, date: ukDate(m.ts), qty: -raw, proceeds: m.considerationGbp });
        bump(custodial, t, raw);
        ev.note = `cross-asset swap: ${m.location}`;
        if (!existing) events.push(ev);
        continue;
      }
      if (m.kind === "acquisition" && raw > 0) {
        if (m.costGbp === null) { warnings.push(`manual ${m.id}: acquisition without cost`); continue; }
        ev.acqs.push({ id: `${ev.id}:a`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: raw, cost: m.costGbp });
        bump(custodial, t, raw);
      } else if (raw < 0 && m.kind === "disposal") {
        // a disposal recorded with its GBP proceeds (e.g. a cross-chain swap out of POL, or a fee paid in POL)
        if (m.considerationGbp == null) { holdManual("disposal without proceeds (consideration_gbp)"); continue; }
        ev.disps.push({ id: `${ev.id}:d`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: -raw, proceeds: m.considerationGbp });
        ev.kind = "manual_disposal";
        ev.priceSource = "recorded proceeds";
        bump(custodial, t, raw);
      } else if (raw < 0) {
        // an exchange fee paid in the token: disposal at market value. POL has no market price source here (never the
        // USDC price): its GBP value must be recorded on the entry (kind "disposal" with consideration_gbp).
        const p = t === "POL" ? null : priceAt(t, m.ts);
        ev.kind = "exchange_fee";
        if (!p) {
          const reason = t === "POL" ? "POL has no market price source: record its GBP value on the manual entry (kind disposal, consideration_gbp)"
            : `no GBP price within 10 minutes for ${t} (exchange fee)`;
          ev.incomplete = { reason, tokens: [t] };
          ev.note = `incomplete: needs review - ${reason}; no gain or loss booked`;
          errors.push(`manual ${m.id}: exchange_fee incomplete: needs review - ${reason}; no gain or loss booked`);
          bump(custodial, t, raw);
          events.push(ev);
          continue;
        }
        ev.priceSource = p.source;
        ev.disps.push({ id: `${ev.id}:d`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: -raw, proceeds: units(t, -raw) * p.gbp });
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
      if (!t) continue;                     // a coin we do not pool: held or listed below (never only printed)
      delta.set(t, (delta.get(t) ?? 0) + Number(l.deltaRaw));
      bump(walletNet, t, Number(l.deltaRaw));
    }
    // custody moves between the owner's exchange accounts and wallets are not disposals: mirror them in custodial holdings
    if (tx.type === "deposit_from_exchange") for (const [t, raw] of delta) if (raw > 0) bump(custodial, t, -raw);
    if (tx.type === "withdraw_to_exchange") for (const [t, raw] of delta) if (raw < 0) bump(custodial, t, -raw);
    if (fee) delta.set("SOL", (delta.get("SOL") ?? 0) + fee);
    const solP = unitPrice("SOL", tx.blockTime, tx.legs);
    const feeGbp = fee && solP ? units("SOL", fee) * solP.gbp : 0;
    if (solP) ev.priceSource = solP.source;

    // tokens that moved but are not pooled (a token that nets to zero inside the transaction has not moved)
    const unpooled = [...new Set(tx.legs.filter((l) => !tokenOf(l.symbol) && l.deltaRaw !== 0n).map((l) => l.symbol))];
    /** Part of this event cannot be valued: book nothing for it, raise an ERROR and mark it for review. */
    const markIncomplete = (reason: string, more: string[] = []) => {
      const tokens = [...new Set([...[...delta].filter(([, r]) => r !== 0).map(([t]) => t as string), ...unpooled, ...more, ...(fee ? ["SOL"] : [])])];
      ev.incomplete = { reason, tokens };
      ev.acqs = []; ev.disps = [];
      ev.note = `incomplete: needs review - ${reason}; no gain or loss booked`;
      errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: ${tx.type} incomplete: needs review - ${reason}; no gain or loss booked`);
    };
    /** A pooled coin (SOL, USDC, POL) moved, apart from the network fee. */
    const pooledMoved = () => [...delta].some(([, r]) => r !== 0);
    // a perps transaction that moves a coin we do not pool is always held: what it did to a position is unknown
    const isPerps = tx.type.startsWith("perps_");
    // a coin we do not pool blocks the valuation only when a pooled coin moved too (or in perps); on its own it is listed (below)
    const priceProblem = (missing: string[]) =>
      unpooled.length && (pooledMoved() || isPerps) ? `${unpooled.join(", ")} moved but is not pooled`
        : missing.length ? `no GBP price within 10 minutes for ${[...new Set(missing)].join(", ")}` : null;

    const received = (missing: string[]): { t: Token; raw: number; gbp: number }[] => {
      const out: { t: Token; raw: number; gbp: number }[] = [];
      for (const [t, raw] of delta) if (raw > 0) {
        const p = unitPrice(t, tx.blockTime, tx.legs);
        if (!p) { missing.push(t); continue; }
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
      const rec: { t: Token; raw: number; gbp: number }[] = [], missing: string[] = [];
      for (const [t, raw] of recv) {
        const p = unitPrice(t, tx.blockTime, allLegs);
        if (!p) { missing.push(t); continue; }
        rec.push({ t, raw, gbp: units(t, raw) * p.gbp });
      }
      const given = [...delta].filter(([, raw]) => raw < 0).map(([t, raw]) => {
        const p = unitPrice(t, tx.blockTime, allLegs);
        if (!p) missing.push(t);
        return { t, raw: -raw, mv: (p?.gbp ?? 0) * units(t, -raw) };
      });
      if (fee && !solP) missing.push("SOL (network fee)");
      const outUnpooled = (parentBySig.get(tx.signature) ?? []).filter((pr) => pr.wallet === tx.escrowOf)
        .flatMap((pr) => pr.legs).filter((l) => !tokenOf(l.symbol) && l.deltaRaw > 0n).map((l) => l.symbol);
      unpooled.push(...outUnpooled.filter((u) => !unpooled.includes(u)));
      const problem = priceProblem(missing);
      if (problem) { markIncomplete(problem, [...recv.keys()]); events.push(ev); continue; }
      // one side missing would book a one-sided journal (a false gain or loss): held instead
      if (!given.length || !rec.length) { markIncomplete("escrow fill without both an input and an output", [...recv.keys()]); events.push(ev); continue; }
      const totalRec = rec.reduce((s2, r) => s2 + r.gbp, 0), totalMv = given.reduce((s2, g) => s2 + g.mv, 0) || 1;
      given.forEach((g, k) => ev.disps.push({ id: `${ev.id}:d${k}`, eventId: ev.id, token: g.t, ts: tx.blockTime, date: ev.date, qty: g.raw, proceeds: totalRec * (g.mv / totalMv) }));
      addAcqs(rec);
      ev.note = `escrow fill: gave ${given.map((g) => `${units(g.t, g.raw)} ${g.t}`).join(" + ")}, received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ")}`;
      events.push(ev);
      continue;
    }

    switch (tx.type) {
      case "swap": case "dca_fill": {
        const missing: string[] = [];
        const rec = received(missing);
        const given = [...delta].filter(([, raw]) => raw < 0).map(([t, raw]) => {
          const p = unitPrice(t, tx.blockTime, tx.legs);
          if (!p) missing.push(t);
          return { t, raw: -raw, mv: (p?.gbp ?? 0) * units(t, -raw) };
        });
        if (fee && !solP) missing.push("SOL (network fee)");
        // sponsored swap: the sponsor's fee is a cost of this swap, rent returned in the repayment is added back to it
        let sFee = 0, sRent = 0, sNote = "", sProblem: string | null = null;
        const sDisps: Disp[] = [], sAcqs: Acq[] = [];
        if (tx.type === "swap" && tx.link?.role === "swap") {
          const rp = linked(tx, tx.link.repay, "sponsor_repay"), ln = linked(tx, tx.link.loan, "sponsor_loan");
          const p = rp ? unitPrice("SOL", rp.blockTime, rp.legs) : null;
          if (!rp || !ln) sProblem = `sponsored swap without its ${!ln ? "loan" : "repayment"} row`;
          else if (!p) sProblem = "no GBP price within 10 minutes for the sponsor fee / rent (SOL)";
          else {
            const fq = Number(tx.link.feeLamports), rq = Number(tx.link.rentLamports), d = ukDate(rp.blockTime);
            sFee = units("SOL", fq) * p.gbp; sRent = units("SOL", rq) * p.gbp;
            if (fq > 0) sDisps.push({ id: `${ev.id}:sponsor-fee`, eventId: ev.id, token: "SOL", ts: rp.blockTime, date: d, qty: fq, proceeds: sFee });
            if (rq > 0) sAcqs.push({ id: `${ev.id}:rent`, eventId: ev.id, token: "SOL", ts: rp.blockTime, date: d, qty: rq, cost: sRent });
            sNote = `; sponsored: loan ${units("SOL", Number(tx.link.loanLamports))} SOL repaid, fee ${units("SOL", fq)} SOL, rent back ${units("SOL", rq)} SOL`;
          }
        }
        const problem = priceProblem(missing) ?? (given.length && !rec.length ? "nothing received that can be valued" : null) ?? sProblem;
        if (problem) { markIncomplete(problem, tx.link?.role === "swap" ? ["SOL"] : []); break; }
        const totalRec = rec.reduce((s, r) => s + r.gbp, 0), totalMv = given.reduce((s, g) => s + g.mv, 0) || 1;
        ev.disps.push(...sDisps); ev.acqs.push(...sAcqs);
        given.forEach((g, i) => ev.disps.push({ id: `${ev.id}:d${i}`, eventId: ev.id, token: g.t, ts: tx.blockTime, date: ev.date, qty: g.raw,
          proceeds: (totalRec - feeGbp - sFee + sRent) * (g.mv / totalMv) }));
        addAcqs(rec);
        ev.note = `swap: gave ${given.map((g) => `${units(g.t, g.raw)} ${g.t}`).join(" + ")}, received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ")}${sNote}`;
        break;
      }
      case "sponsor_loan": case "sponsor_repay": {
        // nothing pooled here: the loan nets to zero, and the fee and rent are booked on the linked swap
        // without its swap, the fee and rent cannot be booked anywhere: held in SOL
        if (!linked(tx, tx.link?.swap, "swap")?.link) { markIncomplete(`${tx.type} whose linked sponsored swap is not in the ledger`, ["SOL"]); break; }
        ev.note = tx.type === "sponsor_loan" ? "sponsor loan of SOL for a swap (not income, not a disposal)"
          : "sponsor loan repaid (not a disposal; the fee and any rent returned are on the swap)";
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
          if (lc?.incomplete) {                             // its close could not be valued: nothing booked on it either
            ev.note = `rent refund ${units("SOL", extra)} SOL for ${lc.id}, which is incomplete: needs review; not booked`;
            errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: rent refund for an incomplete close (${lc.id}); not booked`);
          } else if (lc && p) {                              // rent refund belonging to the last closed position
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
      case "perps_close": if (opts.stockPerps?.has(tx.label)) {
        // STOCK perp: a non-crypto derivative. The crypto "collateral disposed at close" rule is NOT applied.
        // Collateral coming back up to the amount posted is the owner's own cash returning (no event). Any excess
        // received is acquired at market value and any shortfall disposed of at market value, so the crypto pools
        // stay exact; the derivative P&L itself is reported separately, flagged for the adviser.
        const c = coll(tx.wallet);
        const solIn = Math.max(0, delta.get("SOL") ?? 0);
        const settle = Math.min(requests.get(tx.wallet) ?? 0, solIn);
        if (settle > 0) { requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - settle); delta.set("SOL", (delta.get("SOL") ?? 0) - settle); }
        const posted = new Map([...c].filter(([, q]) => q > 0));
        if (!posted.size) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: stock-perp close with no matched collateral`);
        let postedGbp = 0, receivedGbp = 0, k = 0;
        const sTokens = new Set<Token>([...posted.keys(), ...[...delta].filter(([, r]) => r > 0).map(([t2]) => t2)]);
        const sMissing: string[] = [...sTokens].filter((t) => !unitPrice(t, tx.blockTime, tx.legs));
        if (fee && !solP) sMissing.push("SOL (network fee)");
        const sProblem = priceProblem(sMissing);
        if (sProblem) {
          markIncomplete(sProblem, [...posted.keys()]);
          collateral.set(tx.wallet, new Map());
          lastClose.set(tx.wallet, ev);
          break;
        }
        for (const t of sTokens) {
          const p = unitPrice(t, tx.blockTime, tx.legs)!;
          const out = posted.get(t) ?? 0, back = Math.max(0, delta.get(t) ?? 0);
          postedGbp += units(t, out) * p.gbp; receivedGbp += units(t, back) * p.gbp;
          if (back > out) ev.acqs.push({ id: `${ev.id}:sa${k++}`, eventId: ev.id, token: t, ts: tx.blockTime, date: ev.date, qty: back - out, cost: units(t, back - out) * p.gbp });
          if (out > back) ev.disps.push({ id: `${ev.id}:sd${k++}`, eventId: ev.id, token: t, ts: tx.blockTime, date: ev.date, qty: out - back, proceeds: units(t, out - back) * p.gbp });
        }
        if (posted.size && [...delta].some(([t, r]) => r > 0 && !posted.has(t))) warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: stock perp settled in a different token from its collateral`);
        collateral.set(tx.wallet, new Map());
        lastClose.set(tx.wallet, ev);
        const pnl = receivedGbp - postedGbp - feeGbp;
        stockPerps.push({ eventId: ev.id, date: ev.date, wallet: tx.label, signature: tx.signature, postedGbp, receivedGbp, pnlGbp: pnl, note: STOCK_PERP_FLAG });
        ev.kind = "stock_perp_close";
        ev.note = `stock perp closed: posted £${postedGbp.toFixed(2)}, received £${receivedGbp.toFixed(2)}, P&L £${pnl.toFixed(2)} (${STOCK_PERP_FLAG})`;
        break;
      } else {
        const c = coll(tx.wallet);
        const posted = [...c].filter(([, q]) => q > 0);
        if (!posted.length) errors.push(`${tx.signature.slice(0, 8)} ${tx.label}: perps_close with no matched collateral (partial close, missing open, or unsupported pattern) - nothing disposed`);
        // SOL coming back in the close first settles open request escrow (TP/SL / request rent); only the rest is proceeds.
        const solIn = Math.max(0, delta.get("SOL") ?? 0);
        const settle = Math.min(requests.get(tx.wallet) ?? 0, solIn);
        if (settle > 0) { requests.set(tx.wallet, (requests.get(tx.wallet) ?? 0) - settle); delta.set("SOL", (delta.get("SOL") ?? 0) - settle); }
        const missing: string[] = [];
        const rec = received(missing);
        const totalRec = rec.reduce((s, r) => s + r.gbp, 0);
        // proceeds split across the collateral tokens by their market value at the close
        const mv = posted.map(([t, q]) => ({ t, q, v: (unitPrice(t, tx.blockTime, tx.legs)?.gbp ?? NaN) * units(t, q) }));
        for (const m of mv) if (Number.isNaN(m.v)) missing.push(`${m.t} (collateral)`);
        if (fee && !solP) missing.push("SOL (network fee)");
        // nothing coming back (a liquidation) is a real value of zero, not a missing one
        const cProblem = priceProblem(missing);
        if (cProblem) {
          markIncomplete(cProblem, posted.map(([t]) => t));
          collateral.set(tx.wallet, new Map());
          lastClose.set(tx.wallet, ev);
          break;
        }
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
      case "unknown": {
        // an unrecognised transaction that moved a pooled coin (SOL, USDC or POL, apart from the network fee) is an ERROR
        // and held; one that moved only coins we do not pool, or nothing (spam), is a warning: listed, never silent
        const moved = [...delta].filter(([, r]) => r !== 0);
        // on the accepted list (by full signature): only when it moved nothing at all (no coin, pooled or not, no fee
        // paid by the wallet); otherwise the entry is ignored, flagged, and the transaction is handled as before
        const why = opts.accepted?.get(tx.signature);
        if (why !== undefined && !moved.length && !unpooled.length && !fee && !tx.escrowOf) {
          accepted.push(`${tx.signature.slice(0, 8)} ${tx.label}: ${why} (unknown transaction, moved nothing; on the accepted list)`);
          break;
        }
        if (why !== undefined) warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: accepted list entry ignored: it moved something (only a transaction that moved nothing can be accepted)`);
        if (tx.escrowOf) { markIncomplete("unrecognised escrow transaction (not a fill, funding or withdrawal)"); break; }
        if (moved.length) { markIncomplete(`unrecognised transaction moved ${moved.map(([t, r]) => `${units(t, Math.abs(r))} ${t} ${r < 0 ? "out" : "in"}`).join(", ")}`); break; }
        warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: unknown transaction, ${unpooled.length ? `only ${unpooled.join(", ")} moved (not pooled: spam or an airdrop?)` : "nothing moved"}; not pooled`);
        break;
      }
      default:
        ev.note = `${tx.type} (not a disposal)`;
    }
    // a coin we do not pool, in any other transaction: held when a pooled coin moved with it (that movement cannot be
    // valued as a whole); moving on its own it is listed as a warning (spam, airdrops), never silent, never blocking
    if (unpooled.length && !ev.incomplete && tx.type !== "unknown") {
      if (pooledMoved() || isPerps) markIncomplete(`${unpooled.join(", ")} moved but is not pooled`);
      else warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: ${unpooled.join(", ")} moved but is not pooled (no pooled coin moved: listed, not an error)`);
    }
    // a network fee that cannot be valued makes the event incomplete, whatever its type (swaps etc. did so above)
    if (fee && !solP && !ev.incomplete) markIncomplete("no GBP price within 10 minutes for SOL (network fee)");
    if (fee && solP && !ev.incomplete) ev.disps.push({ id: `${ev.id}:fee`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: fee, proceeds: feeGbp });
    events.push(ev);
  }
  // everything owned = wallet balances + custodial balances + amounts parked in positions / requests / DCA escrow
  const holdings = new Map<Token, number>();
  for (const t of TOKENS) {
    let h = (walletNet.get(t) ?? 0) + (custodial.get(t) ?? 0) + (dcaEscrow.get(t) ?? 0);
    for (const c of collateral.values()) h += c.get(t) ?? 0;
    if (t === "SOL") for (const r of requests.values()) h += r;
    holdings.set(t, h);
  }
  return { events, warnings, errors, holdings, stockPerps, accepted };
}
