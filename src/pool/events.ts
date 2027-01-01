// Ledger -> CGT events (acquisitions / disposals per token) for an individual's PERSONAL wallets. Pure given its inputs.
// Treatment (v1; perps and fee points to be confirmed by an adviser, see report):
//  - swap / dca_fill: disposal of the token(s) given; proceeds = market value of what was received, less the wallet's
//    network fee (incidental cost of disposal); the token received is acquired at its market value.
//  - perps (treatment to be confirmed by an accountant): collateral is tracked per POSITION from the Jupiter Perps
//    events (pool/perps.ts); a trade runs from an increase into an empty position to size 0. Opening / increasing:
//    the tokens that left the wallet move into that position (not a disposal; stay in the pool); collateral taken out
//    with no size removed is a return, not a sale. A request's escrow is tied to its fill or cancel by the request key.
//  - perps_tpsl / perps_limit_place / dca_deposit: escrow or rent (not a disposal). perps_request_cancel: escrow back;
//    any excess over open requests is a rent refund that belongs to the last close (extra proceeds + SOL acquired).
//  - perps_close: disposal of that position's collateral (all of it on a full close; on a partial close the share from
//    the event's collateral before/after, cross-checked with the size share, more than 0.5 points apart = ERROR),
//    per token (the collateral token is disposed of at close); proceeds = market value of everything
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
import { isNewCoin, RATE_TOLERANCE } from "./coins.js";
import type { SponsorLink } from "../ledger/classify.js";
import type { PerpsEvent } from "../ledger/perps-events.js";
import { big, closeShare, coinOfCustody, collateralCoinOf, DECREASES, decreaseSizes, INCREASES, marketOf, NEUTRAL, PERPS_FLAG, PERPS_TYPES, type PerpsClose, type PerpsOpen, pct,
  positionsOf, type Req, REQUEST_CREATES, REQUEST_TIME_TOLERANCE_S, SALE_AT_OPEN_FLAG, type SaleAtOpen, short, sideOf, tokenOfCoin, tokenOfMint, type Trade, usd } from "./perps.js";

export interface TxRow {
  signature: string; wallet: string; label: string; type: string; blockTime: number; feeLamports: number; walletPaidFee: boolean;
  legs: { symbol: string; deltaRaw: bigint; gbp: number | null; priceSource?: string }[];
  /** Set for rows of an escrow sub-account (e.g. a DCA order escrow): the owning wallet's address. */
  escrowOf?: string;
  /** Token accounts the wallet owns that this transaction closed (any transaction type), with their lamports. */
  ownClosed?: [string, number][];
  /** A Jupiter order-engine swap: token accounts of the wallet created here with rent the wallet itself paid (read.ts). */
  ownCreated?: [string, number][];
  /** Set on the rows of a linked sponsored swap (loan, swap, repayment). */
  link?: SponsorLink;
  /** A swap: the fee a wallet or website took, in the coin received (base units), read from the transaction (read.ts). */
  walletFee?: { symbol: string; raw: bigint };
  /** Jupiter Perps events of this transaction (ledger/perps-events.ts), or what could not be read. */
  perps?: { events: PerpsEvent[]; errors: string[];
    /** accounts this transaction created / closed (lamports), so a rent refund goes back to whoever paid that account */
    accounts?: { created: [string, number][]; closed: [string, number][];
      /** token accounts the WALLET itself owns (e.g. its wrapped SOL account) created / closed here: its own money, not rent */
      ownCreated?: [string, number][]; ownClosed?: [string, number][] } };
}
export { PERPS_FLAG, type PerpsClose, type PerpsOpen } from "./perps.js";
export interface ManualRow { id: string; kind: string; ts: number; asset: string; amount: string; costGbp: number | null; location: string; considerationGbp?: number | null; reference?: string | null }
export interface Event {
  id: string; ts: number; date: string; wallet: string; kind: string; signature?: string; note: string; priceSource: string;
  acqs: Acq[]; disps: Disp[];
  /** Set when part of the event could not be valued: nothing was booked for it. tokens = every token it moved. */
  incomplete?: { reason: string; tokens: string[];
    /** never used to explain a pool vs holdings mismatch (unreadable perps events, unrecognised transactions) */
    noExplain?: boolean };
  /** How this event changed what is owned, per coin (base units): `moved` = wallet, custodial and escrow balances (the
   *  network fee included); `tracked` = collateral and order money tracked on positions and orders. Used to explain a
   *  pool vs holdings mismatch by incomplete events (which book nothing). */
  change?: { moved: Partial<Record<Token, number>>; tracked: Partial<Record<Token, number>> };
  /** REPORT ONLY: a swap's wallet or website fee, in the coin received (base units) and in pounds at that coin's price. It
   *  is already outside what the wallet received, so the proceeds (the value received) are net of it. */
  walletFee?: { token: Token; raw: number; gbp: number | null };
}
export type PriceAt = (token: Token, ts: number) => { gbp: number; source: string } | null;

// POL: 8 internal decimals (manual entries only). BTC, ETH, USDT: their decimals on chain (pool/coins.ts)
export const DECIMALS: Record<Token, number> = { SOL: 9, USDC: 6, POL: 8, BTC: 8, ETH: 8, USDT: 6 };
/** A movement's coin: read.ts names BTC, ETH and USDT by their exact mints; any other symbol is not pooled. */
const tokenOf = (s: string): Token | null => (s === "SOL" || s === "wSOL" ? "SOL" : (["USDC", "POL", "BTC", "ETH", "USDT"] as string[]).includes(s) ? s as Token : null);
export const ukDate = (ts: number) => new Date(ts * 1000).toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const units = (t: Token, raw: number) => raw / 10 ** DECIMALS[t];

export interface BuildResult {
  events: Event[]; warnings: string[];
  errors: string[];                       // must not pass unnoticed: unmatched closes, unpooled tokens, bad withdrawals
  /** for each ERROR, in order: the id of the event it belongs to (held), or null */
  errorEvents: (string | null)[];
  holdings: Map<Token, number>;           // independent count of everything owned (wallets + custodial + escrow/collateral)
  /** Stock-perp settlements (non-crypto derivatives): reported, not treated as crypto gains. */
  stockPerps: StockPerp[];
  /** One record per perps close (market, side, size, prices, fees, result), for the bookkeeper view. */
  perpsCloses: PerpsClose[];
  /** Collateral still posted at the end of our records (open, or later history missing). */
  perpsOpen: PerpsOpen[];
  /** Listed in the report, not errors: requests made before our records, requests not yet filled or cancelled. */
  perpsNotes: string[];
  /** Perps opens (or keeper fills) where the coin paid in was swapped into the collateral coin: that coin was sold then. */
  perpsSalesAtOpen: SaleAtOpen[];
  /** Unknown transactions on the accepted list that moved nothing: listed as accepted, not warnings. */
  accepted: string[];
  /** Transactions no wallet of ours signed that changed no balance of ours (classified no_effect): listed, nothing booked. */
  noEffect: string[];
}
export interface StockPerp { eventId: string; date: string; wallet: string; signature: string; postedGbp: number; receivedGbp: number; pnlGbp: number; note: string }
/** Small unrequested receipts alert when more than this many arrive in a UK day, or they total over this in a day. */
export const SMALL_RECEIPTS_PER_DAY = 5;
export const SMALL_RECEIPTS_SOL_PER_DAY = 1_000_000;   // 0.001 SOL in lamports
export const STOCK_PERP_FLAG ="non-crypto derivative: separate treatment, adviser to confirm";

export function buildEvents(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt, opts: { stockPerps?: Set<string>; accepted?: Map<string, string> } = {}): BuildResult {
  const accepted: string[] = [], noEffect: string[] = [];
  const warnings: string[] = [], errors: string[] = [];
  // the event each ERROR belongs to (null: none). An ERROR whose event is held is tied to it; any other refuses a commit.
  const errorEvents: (string | null)[] = [];
  const fail = (msg: string, eventId: string | null) => { errors.push(msg); errorEvents.push(eventId); };
  const stockPerps: StockPerp[] = [];
  const events: Event[] = [];
  // perps: collateral per POSITION (Jupiter Perps events); a trade = one position account from empty back to size 0
  const trades = new Map<string, Trade>(), tradeSeq = new Map<string, number>();
  const reqs = new Map<string, Req>();                // request key -> what it escrowed and whether it was filled/cancelled
  const perpsCloses: PerpsClose[] = [];
  const perpsNotes: string[] = [];                    // things listed in the report, not errors (e.g. requests made before our records)
  const perpsSalesAtOpen: SaleAtOpen[] = [];          // opens where the coin paid in was sold for the collateral coin
  const tradeClose = new Map<Trade, Event>();         // a trade -> its (last) close event
  // account -> who paid its rent (an order placed on its own, or a trade); when the account closes, its lamports go back
  // to that payer, whichever transaction closes it (e.g. a token account a TP/SL created, closed later by the close)
  const rentPayer = new Map<string, { order: Req | null; trade: Trade | null }>();
  const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
  const walletNet = new Map<Token, number>(), custodial = new Map<Token, number>(), dcaEscrow = new Map<Token, number>();
  const bump = (m: Map<Token, number>, t: Token, v: number) => m.set(t, (m.get(t) ?? 0) + v);
  // (order money is held per order: reqs.get(key).held, per coin; there is no per-wallet pool)
  const lastClose = new Map<string, Event>();         // position key -> its last close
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

  // What each item changes in what is owned, recorded on its event: `moved` (wallet, custodial and escrow balances,
  // the fee included) and `tracked` (collateral on positions and money held by orders). An incomplete event books
  // nothing, so its change is exactly what it adds to a pool vs holdings mismatch.
  const ownedNow = () => { const m = new Map<Token, number>(); for (const t of TOKENS) m.set(t, (walletNet.get(t) ?? 0) + (custodial.get(t) ?? 0) + (dcaEscrow.get(t) ?? 0)); return m; };
  const trackedNow = () => {
    const m = new Map<Token, number>();
    for (const tr of trades.values()) for (const [t, q] of tr.posted) m.set(t, (m.get(t) ?? 0) + q);
    for (const r of reqs.values()) for (const [t, q] of r.held) m.set(t, (m.get(t) ?? 0) + q);
    return m;
  };
  let curEv: Event | null = null, baseMoved = ownedNow(), baseTracked = trackedNow();
  const recordChange = () => {
    const mv = ownedNow(), tk = trackedNow();
    if (curEv) {
      const c = (curEv.change ??= { moved: {}, tracked: {} });
      for (const t of TOKENS) {
        const dm = (mv.get(t) ?? 0) - (baseMoved.get(t) ?? 0), dt = (tk.get(t) ?? 0) - (baseTracked.get(t) ?? 0);
        if (dm) c.moved[t] = (c.moved[t] ?? 0) + dm;
        if (dt) c.tracked[t] = (c.tracked[t] ?? 0) + dt;
      }
    }
    curEv = null; baseMoved = mv; baseTracked = tk;
  };
  // a token account the wallet owns, created in a perps transaction and still open: its rent is the wallet's money
  const ownOpen = new Map<string, number>();

  for (const it of items) {
    recordChange();
    if (it.m) {
      const m = it.m, t = tokenOf(m.asset);
      if (m.asset === "GBP") continue;   // fiat-only records (e.g. a card/deposit fee) are not cryptoasset events
      if (!t) { warnings.push(`manual ${m.id}: asset ${m.asset} not pooled`); continue; }
      const raw = Math.round(Number(m.amount) * 10 ** DECIMALS[t]);
      // a manual swap is two entries (swap_out = disposal with proceeds, swap_in = acquisition at cost) sharing a reference:
      // they form ONE event, so the journal shows the trade (Dr token in, Cr token out, gain/loss) rather than a funding line
      const swapKey = (m.kind === "swap_out" || m.kind === "swap_in") && m.reference ? `S-${m.reference}` : null;
      /** An entry that cannot be booked is HELD (an ERROR tied to its event; it and later events in its coin wait), not
       *  skipped: the coin still moved. A manual swap is one event, so both its legs are held together. */
      const holdManual = (reason: string) => {
        const id = swapKey ?? `M-${m.id}`, e0 = events.find((e) => e.id === id);
        const hev: Event = e0 ?? { id, ts: m.ts, date: ukDate(m.ts), wallet: "CUSTODIAL", kind: swapKey ? "manual_swap" : `manual_${m.kind}`, note: "", priceSource: "", acqs: [], disps: [] };
        const tokens = new Set<string>([...(hev.incomplete?.tokens ?? []), ...hev.acqs.map((a) => a.token), ...hev.disps.map((d) => d.token), t]);
        hev.acqs = []; hev.disps = [];
        hev.incomplete = { reason: hev.incomplete ? `${hev.incomplete.reason}; ${reason}` : reason, tokens: [...tokens] };
        hev.note = `incomplete: needs review - ${hev.incomplete.reason}; no gain or loss booked`;
        curEv = hev;
        bump(custodial, t, raw);
        if (!e0) events.push(hev);
        fail(`manual ${m.id}: ${m.kind} incomplete: needs review - ${reason}; no gain or loss booked`, id);
      };
      if ((m.kind === "swap_out" || m.kind === "swap_in") && !swapKey) { holdManual(`${m.kind} without a reference linking its other leg`); continue; }
      const existing = swapKey ? events.find((e) => e.id === swapKey) : undefined;
      if (existing?.incomplete) {           // the other leg of a held manual swap: held with it
        existing.incomplete.tokens = [...new Set([...existing.incomplete.tokens, t])];
        curEv = existing;
        bump(custodial, t, raw);
        continue;
      }
      const ev: Event = existing ?? { id: swapKey ?? `M-${m.id}`, ts: m.ts, date: ukDate(m.ts), wallet: "CUSTODIAL", kind: swapKey ? "manual_swap" : `manual_${m.kind}`,
        note: `${m.location}`, priceSource: "recorded cost", acqs: [], disps: [] };
      curEv = ev;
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
      } else if (raw < 0 && (m.kind === "disposal" || m.kind === "sale_gbp")) {
        // a disposal recorded with its GBP proceeds (e.g. a cross-chain swap out of POL, or a fee paid in POL). "sale_gbp"
        // marks a sale for pounds (e.g. coins sold for pounds on a payment app): the same tax treatment; its journal sends the pounds received
        // to personal funds (xero/event-journals.ts)
        if (m.considerationGbp == null) { holdManual(`${m.kind === "sale_gbp" ? "sale for pounds" : "disposal"} without proceeds (consideration_gbp)`); continue; }
        ev.disps.push({ id: `${ev.id}:d`, eventId: ev.id, token: t, ts: m.ts, date: ev.date, qty: -raw, proceeds: m.considerationGbp });
        ev.kind = m.kind === "sale_gbp" ? "manual_sale_gbp" : "manual_disposal";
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
          fail(`manual ${m.id}: exchange_fee incomplete: needs review - ${reason}; no gain or loss booked`, ev.id);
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
    curEv = ev;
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
    // token accounts the wallet itself owns (e.g. its wrapped SOL account) created or closed here: their rent is still the
    // wallet's own money, so it is neither spent nor order rent, nor close proceeds when it comes back
    // (a Jupiter order-engine swap's: only the accounts whose rent the wallet itself paid; read.ts ownCreated)
    for (const [k, l] of [...(tx.perps?.accounts?.ownCreated ?? []), ...(tx.ownCreated ?? [])]) { delta.set("SOL", (delta.get("SOL") ?? 0) + l); bump(walletNet, "SOL", l); ownOpen.set(k, l); }
    // closed again (by this or ANY other transaction: a swap that unwraps SOL, a plain close-account): the rent coming back
    // is the wallet's own money already counted, not income and not proceeds. Only for an account a perps transaction
    // created (ownOpen): one another transaction created (e.g. a swap, whose rent it booked) gives its rent back normally
    for (const [k, l] of [...(tx.perps?.accounts?.ownClosed ?? []), ...(tx.ownClosed ?? [])]) if (ownOpen.has(k)) {
      delta.set("SOL", (delta.get("SOL") ?? 0) - l); bump(walletNet, "SOL", -l); ownOpen.delete(k);
    }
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
      fail(`${tx.signature.slice(0, 8)} ${tx.label}: ${tx.type} incomplete: needs review - ${reason}; no gain or loss booked`, ev.id);
    };
    /** A pooled coin moved, apart from the network fee. */
    const pooledMoved = () => [...delta].some(([, r]) => r !== 0);
    // BTC, ETH, USDT: each Coinbase price is compared with the rate the trade itself used; more than 1% apart is a
    // problem (an ERROR that holds). A missing price is not a problem here (it is held as a missing price elsewhere).
    const gbp2 = (x: number) => x.toFixed(2);
    const apart = (coin: Token, coinbase: number, own: number, what: string): string | null =>
      Math.abs(own / coinbase - 1) > RATE_TOLERANCE
        ? `${coin} price £${gbp2(coinbase)} from Coinbase is ${pct(Math.abs(own / coinbase - 1))} from the rate in ${what} (£${gbp2(own)} a ${coin}): more than 1% apart` : null;
    /** qa of coin a traded for qb of coin b (base units): the new coin's Coinbase price against the other coin's */
    const crossRate = (a: Token, qa: number, b: Token, qb: number, what: string): string | null => {
      if ((!isNewCoin(a) && !isNewCoin(b)) || a === b || qa <= 0 || qb <= 0) return null;
      const pa = priceAt(a, tx.blockTime), pb = priceAt(b, tx.blockTime);
      if (!pa || !pb) return null;
      return isNewCoin(a) ? apart(a, pa.gbp, (units(b, qb) * pb.gbp) / units(a, qa), what) : apart(b, pb.gbp, (units(a, qa) * pa.gbp) / units(b, qb), what);
    };
    /** q of a new coin worth usdAmount dollars to Jupiter (its payout or collateral rate), in pounds at the stored USDC price */
    const usdRate = (coin: Token, q: number, usdAmount: number, what: string): string | null => {
      if (!isNewCoin(coin) || q <= 0 || usdAmount <= 0) return null;
      const pc = priceAt(coin, tx.blockTime), pu = priceAt("USDC", tx.blockTime);
      if (!pc || !pu) return null;
      return apart(coin, pc.gbp, (usdAmount / units(coin, q)) * pu.gbp, what);
    };
    // a coin we do not pool blocks the valuation only when a pooled coin moved too; on its own it is listed (below)
    const priceProblem = (missing: string[]) =>
      unpooled.length && pooledMoved() ? `${unpooled.join(", ")} moved but is not pooled`
        : missing.length ? `no GBP price within 10 minutes for ${[...new Set(missing)].join(", ")}` : null;

    /** A perps transaction whose effect cannot be booked (events that cannot be read, or a coin we do not pool moved):
     *  what it did to any position or order is unknown, so it holds SOL, USDC and every coin this wallet has posted as
     *  collateral or order money; it never explains a pool vs holdings mismatch, and its ERROR is never tied to the held
     *  event (it refuses a --commit). */
    const holdPerps = (reason: string) => {
      const coins = new Set<string>(["SOL", "USDC"]);
      for (const tr of trades.values()) if (tr.label === tx.label) for (const [t, q] of tr.posted) if (q > 0) coins.add(t);
      for (const r of reqs.values()) if (r.wallet === tx.wallet) for (const [t, q] of r.held) if (q > 0) coins.add(t);
      markIncomplete(reason, [...coins]);
      ev.incomplete!.noExplain = true;
      errorEvents[errorEvents.length - 1] = null;
    };
    /** The transaction's Jupiter Perps events, or null (and the event marked incomplete) if they cannot be used. */
    const perpsEvents = (): PerpsEvent[] | null => {
      if (!tx.perps) { holdPerps("no Jupiter Perps events read for this transaction"); return null; }
      if (tx.perps.errors.length) { holdPerps(`Jupiter Perps events could not be read: ${tx.perps.errors.join("; ")}`); return null; }
      const odd = tx.perps.events.filter((x) => !INCREASES.has(x.name) && !DECREASES.has(x.name) && !REQUEST_CREATES.has(x.name) && x.name !== "ClosePositionRequestEvent"
        && !NEUTRAL.has(x.name) && !/Collateral/.test(x.name));
      if (odd.length) { markIncomplete(`Jupiter Perps event(s) not handled: ${[...new Set(odd.map((x) => x.name))].join(", ")}`); return null; }
      // every event that names an owner must name the wallet being read
      for (const x of tx.perps.events) {
        const owner = x.f.owner ?? x.f.owner;
        if (owner !== undefined && owner !== tx.wallet) { markIncomplete(`${x.name} owner ${short(String(owner))} is not this wallet`); return null; }
      }
      return tx.perps.events;
    };
    /** Requests created (TP/SL, limit or market order, close request) and closed (filled or cancelled) in this
     *  transaction, in order. A close carries the request creation time: within REQUEST_TIME_TOLERANCE_S of the
     *  transaction that created the request when we hold it, never after this transaction; a request created before
     *  our records is accepted up to this transaction and listed. Returns a problem (an ERROR) or null. */
    const trackRequests = (pe: PerpsEvent[]): string | null => { for (const x of pe) {
      const rk = String(x.f.request);
      if (REQUEST_CREATES.has(x.name)) {
        const change = Number(x.f.change ?? 0);
        const escrow = x.name === "InstantCreateLimitOrderEvent" || (x.name === "CreatePositionRequestEvent" && change === 1) ? Number(big(x.f.collateral)) : 0;
        reqs.set(rk, { key: rk, pos: String(x.f.position), wallet: tx.wallet, collateral: escrow, mint: String(x.f.requestMint ?? x.f.collMint), sig: tx.signature,
          resolved: false, createdAt: tx.blockTime, trade: trades.get(String(x.f.position)) ?? null, change, held: new Map(), rentInTrade: false, closedSig: null });
      } else if (x.name === "ClosePositionRequestEvent") {
        const r = reqs.get(rk), ct = x.f.requestCreated;
        const who = `${x.name} (${x.bytes ?? "?"} bytes) in ${tx.signature.slice(0, 8)}`;
        if (ct !== undefined) {
          const t = Number(ct);
          if (t > tx.blockTime) return `${who}: request creation time ${t} is ${t - tx.blockTime} s after this transaction`;
          if (r && Math.abs(t - r.createdAt) > REQUEST_TIME_TOLERANCE_S)
            return `${who}: request creation time ${t} is ${Math.abs(t - r.createdAt)} s from the transaction that created it (${r.sig.slice(0, 8)})`;
          if (!r) perpsNotes.push(`request created before our records: ${short(rk)} (closed in ${tx.signature.slice(0, 8)} on ${ev.date}, created ${new Date(t * 1000).toISOString().slice(0, 16)}Z)`);
        }
        if (r) { r.resolved = true; r.closedSig = tx.signature; }
      }
    } return null; };
    type Dec = { problem: string; key?: string; e?: PerpsEvent; tr?: Trade } | { problem: null; key: string; e: PerpsEvent; tr: Trade; s: ReturnType<typeof decreaseSizes>;
      ret: boolean; share: number; sizeShare: number; full: boolean };
    /** The one decrease of this close, checked against its position's trade. */
    const decreaseOf = (pe: PerpsEvent[]): Dec => {
      const decs = pe.filter((x) => DECREASES.has(x.name)), keys = positionsOf(pe);
      if (keys.length > 1) return { problem: `${keys.length} positions in one transaction: what came back cannot be split between them` };
      if (decs.length !== 1) return { problem: decs.length ? "several decreases of one position in one transaction" : "no decrease event in this close", key: keys[0] };
      const e = decs[0]!, key = String(e.f.position), tr = trades.get(key), s = decreaseSizes(e);
      if (!tr) return { problem: `position ${short(key)} was opened before our records (no open seen)`, key, e };
      if (tr.incomplete) return { problem: `position ${short(key)} is incomplete (${tr.incomplete})`, key, e, tr };
      if (tr.size !== s.before) return { problem: `size chain broken on position ${short(key)}: $${usd(s.before).toFixed(2)} before this close, $${usd(tr.size).toFixed(2)} tracked`, key, e, tr };
      const pot = e.f.positionOpened;
      if (pot != null && tr.openTime !== null && big(pot) !== tr.openTime)
        return { problem: `open time ${pot} differs from this trade's ${tr.openTime}: the position account was reused without our records seeing it`, key, e, tr };
      if (e.f.request) { const r = reqs.get(String(e.f.request)); if (r) { r.resolved = true; r.closedSig = tx.signature; } }   // a filled request
      if (s.removed === 0n && e.name !== "LiquidateFullPositionEvent") return { problem: null, key, e, tr, s, ret: true, share: 0, sizeShare: 0, full: false };
      const cs = closeShare(e);
      if (cs.problem) return { problem: cs.problem, key, e, tr };
      return { problem: null, key, e, tr, s, ret: false, share: cs.share, sizeShare: cs.sizeShare, full: cs.full };
    };
    /** The orders a transaction closes (filled or cancelled), as they stood BEFORE this transaction (an order may be
     *  closed and placed again under the same key in one transaction), and any closed that we never saw placed. */
    const closedOrders = (pe: PerpsEvent[]) => {
      const keys = pe.filter((x) => x.name === "ClosePositionRequestEvent").map((x) => String(x.f.request));
      return { closed: keys.filter((k) => reqs.has(k)).map((k) => reqs.get(k)!), unknown: keys.filter((k) => !reqs.has(k)) };
    };
    /** Accounts this transaction created are paid for by `payer` (their rent comes back to it when they close). */
    const payFor = (payer: { order: Req | null; trade: Trade | null }) => { for (const [k] of tx.perps?.accounts?.created ?? []) rentPayer.set(k, payer); };
    /** Accounts this transaction closed: their lamports go back to the ORDER that paid for them first (e.g. a token
     *  account a TP/SL created, closed later by the position's close). A trade's own rent stays with the trade's money. */
    const returnRent = () => {
      for (const [k, lamports] of tx.perps?.accounts?.closed ?? []) {
        const p = rentPayer.get(k);
        rentPayer.delete(k);
        if (!p?.order) continue;
        // whatever else moved in this transaction (an open's net SOL can be outgoing): the account's lamports are that
        // order's money coming back, so they are taken out of what the wallet's net movement is attributed to
        const h = p.order.held.get("SOL") ?? 0, take = Math.min(h, lamports);
        if (take > 0) { p.order.held.set("SOL", h - take); delta.set("SOL", (delta.get("SOL") ?? 0) - take); }
      }
    };
    /** Money coming back (positive delta) first returns what the orders closed IN THIS transaction held, coin by coin.
     *  It never settles any other order. */
    const settleClosed = (closed: Req[]) => {
      for (const r of closed) for (const [t, h] of r.held) {
        const take = Math.min(h, Math.max(0, delta.get(t) ?? 0));
        if (take > 0) { r.held.set(t, h - take); delta.set(t, (delta.get(t) ?? 0) - take); }
      }
    };
    /** Money that left the wallet pays for the orders created in this transaction: each order's escrow in its own coin,
     *  then the rest of the SOL is rent, shared equally. Returns a problem (an ERROR) or null. */
    const fundOrders = (made: Req[]): string | null => {
      const out = new Map<Token, number>();
      for (const [t, raw] of delta) {
        if (raw > 0) return `${units(t, raw)} ${t} came back in a transaction that only places orders`;
        if (raw < 0) out.set(t, -raw);
      }
      if (!made.length) return out.size ? `${[...out].map(([t, q]) => `${units(t, q)} ${t}`).join(" + ")} left the wallet for an order no event names` : null;
      for (const r of made) if (r.collateral > 0) {
        const t = tokenOfMint(r.mint);
        if (!t) return `order ${short(r.key)} escrows ${short(r.mint)}, a coin we do not pool`;
        const o = out.get(t) ?? 0;
        if (o < r.collateral) return `order ${short(r.key)} escrows ${units(t, r.collateral)} ${t} but only ${units(t, o)} ${t} left the wallet`;
        out.set(t, o - r.collateral); r.held.set(t, (r.held.get(t) ?? 0) + r.collateral);
      }
      for (const [t, q] of out) if (t !== "SOL" && q > 0) return `${units(t, q)} ${t} left the wallet beyond the orders' escrow`;
      const rent = out.get("SOL") ?? 0, each = Math.floor(rent / made.length);
      made.forEach((r, i) => r.held.set("SOL", (r.held.get("SOL") ?? 0) + (i === made.length - 1 ? rent - each * (made.length - 1) : each)));
      return null;
    };
    /** Orders placed (TP/SL, limit or market order, a close placed as a request): each holds its own money. */
    const placeRequests = (pe: PerpsEvent[] | null, note: string) => {
      if (!pe) return;
      const rp = trackRequests(pe);
      if (rp) { markIncomplete(rp, ["SOL"]); return; }
      const made = pe.filter((x) => REQUEST_CREATES.has(x.name)).map((x) => reqs.get(String(x.f.request))!);
      const fp = fundOrders(made);
      if (fp) { markIncomplete(fp, ["SOL", "USDC"]); return; }
      if (made.length) payFor({ order: made[0]!, trade: null });   // several orders in one transaction: the first one is named payer
      ev.note = note;
    };
    /** Orders closed (cancelled, or closed and placed again): each gets back what IT held; anything more is rent that a
     *  TRADE paid (an order placed inside an open) and goes back to that trade (its collateral while open, extra
     *  proceeds on its close once closed). Never to another order or trade, never below zero. */
    const requestsBack = (pe: PerpsEvent[] | null) => {
      if (!pe) return;
      const { closed, unknown } = closedOrders(pe);
      const rp = trackRequests(pe);
      if (rp) { markIncomplete(rp, ["SOL"]); return; }
      returnRent();
      settleClosed(closed);
      const made = pe.filter((x) => REQUEST_CREATES.has(x.name)).map((x) => reqs.get(String(x.f.request))!);
      if (made.length) payFor({ order: made[0]!, trade: null });
      if (made.length) {                                 // an order closed and placed again in one transaction (a TP/SL moved)
        if (closed.some((r) => r.rentInTrade) || made.some((r) => r.collateral > 0)) { markIncomplete("orders closed and placed in one transaction, with rent paid by a trade or escrow: not supported", ["SOL"]); return; }
        let pool = closed.reduce((sm, r) => sm + (r.held.get("SOL") ?? 0), 0);
        for (const r of closed) r.held.set("SOL", 0);
        // accounts the closed orders paid for, still open, now belong to the new order (their money moved to it)
        for (const [k, p] of rentPayer) if (p.order && closed.includes(p.order)) rentPayer.set(k, { order: made[0]!, trade: null });
        const sol = delta.get("SOL") ?? 0;
        if (sol > 0) { markIncomplete(`more SOL came back than the closed orders held (${units("SOL", sol)} SOL over)`, ["SOL"]); return; }
        pool -= sol; delta.set("SOL", 0);
        const each = Math.floor(pool / made.length);
        made.forEach((r, i) => r.held.set("SOL", i === made.length - 1 ? pool - each * (made.length - 1) : each));
        ev.note = "order closed and placed again (its rent moves to the new order; not a disposal)";
        return;
      }
      for (const [t, raw] of delta) {
        if (raw < 0) { markIncomplete(`${units(t, -raw)} ${t} left the wallet in a transaction that only closes orders`, [t]); return; }
        if (raw > 0 && t !== "SOL") { markIncomplete(`more ${t} came back than order ${closed.map((r) => short(r.key)).join(", ") || "?"} held (${units(t, raw)} ${t} over)`, [t]); return; }
      }
      const extra = Math.max(0, delta.get("SOL") ?? 0);
      if (extra <= 0) { ev.note = "request escrow returned (not a disposal)"; return; }
      if (unknown.length) { markIncomplete(`rent refund for request ${short(unknown[0]!)}, created before our records`, ["SOL"]); return; }
      const payers = [...new Set(closed.filter((r) => r.rentInTrade).map((r) => r.trade))];
      if (!payers.length) { markIncomplete(`more SOL came back than order ${closed.map((r) => short(r.key)).join(", ") || "?"} held (${units("SOL", extra)} SOL over)`, ["SOL"]); return; }
      if (payers.length > 1) { markIncomplete("rent refund for orders of several trades", ["SOL"]); return; }
      const t = payers[0];
      if (!t) { markIncomplete("rent refund for an order placed while no trade was open on its position", ["SOL"]); return; }
      if (trades.get(t.key) === t) {                     // that trade is still open: the rent goes back to its collateral
        const have = t.posted.get("SOL") ?? 0;
        if (extra > have) { markIncomplete(`rent refund of ${units("SOL", extra)} SOL would take trade ${t.seq} of position ${short(t.key)} below zero (it holds ${units("SOL", have)} SOL)`, ["SOL"]); return; }
        t.posted.set("SOL", have - extra);
        ev.note = `rent refund ${units("SOL", extra)} SOL to trade ${t.seq} of position ${short(t.key)}, still open (escrow back)`;
        return;
      }
      const lc = tradeClose.get(t), p = unitPrice("SOL", tx.blockTime, tx.legs);
      if (lc?.incomplete) {                              // its close could not be valued: this refund cannot be booked either
        markIncomplete(`rent refund ${units("SOL", extra)} SOL for ${lc.id}, which is incomplete`, ["SOL"]);
      } else if (lc && p) {                              // that trade has closed: extra proceeds on its close
        const gbp = units("SOL", extra) * p.gbp;
        // spread over the close's main disposals by their proceeds (never by quantity: tokens have different units)
        const main = lc.disps.filter((d) => !d.id.endsWith(":fee"));
        const tgt = main.length ? main : lc.disps, tot = tgt.reduce((sm, x) => sm + Math.max(0, x.proceeds), 0);
        tgt.forEach((d) => { d.proceeds += tot > 0 ? gbp * (Math.max(0, d.proceeds) / tot) : gbp / tgt.length; });
        lc.acqs.push({ id: `${lc.id}:r${lc.acqs.length}`, eventId: lc.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: extra, cost: gbp });
        ev.note = `rent refund ${units("SOL", extra)} SOL, added to the proceeds of ${lc.id} (trade ${t.seq})`;
      } else markIncomplete(`rent refund for trade ${t.seq} of position ${short(t.key)}, which has no close`, ["SOL"]);
    };
    /** Collateral taken out of a trade (money coming back, after any orders closed here took theirs). Back in the same
     *  coin: a return (not a sale), never more than the trade holds. Paid out in a DIFFERENT coin: a sale of the coin
     *  withdrawn at the value of what was received, only if the pool swap matches exactly (it swaps the trade's
     *  collateral and pays out exactly what reached the wallet). Returns a problem (an ERROR) or null. */
    const withdrawBack = (tr: Trade, pe: PerpsEvent[], parts: string[]): string | null => {
      for (const [t, raw] of delta) {
        if (raw <= 0) continue;
        const posted = tr.posted.get(t) ?? 0;
        if (raw <= posted) { tr.posted.set(t, posted - raw); parts.push(`withdrawn ${units(t, raw)} ${t}`); continue; }
        if (posted > 0) return `collateral withdrawal of ${units(t, raw)} ${t} exceeds the ${units(t, posted)} ${t} posted`;
        const c = tokenOfCoin(tr.collCoin);
        const sw = pe.find((x) => x.name === "PoolSwapEvent" && String(x.f.inCustody) === tr.collCustody);
        const amountIn = sw ? Number(big(sw.f.tokensIn)) : 0, out = sw ? Number(big(sw.f.tokensOutNet)) : 0;
        if (!sw || !c) return `collateral withdrawn and paid out in ${t}, with no swap of the position's ${tr.collCoin} collateral to show what was withdrawn`;
        if (out !== raw) return `collateral withdrawn (${units(c, amountIn)} ${c}) and paid out in ${t}: the swap gave ${units(t, out)} ${t}, the wallet got ${units(t, raw)} ${t}`;
        if ((tr.posted.get(c) ?? 0) < amountIn) return `collateral withdrawn (${units(c, amountIn)} ${c}) and paid out in ${t}: more than the ${units(c, tr.posted.get(c) ?? 0)} ${c} posted`;
        const p = unitPrice(t, tx.blockTime, tx.legs);
        if (!p) return `collateral withdrawn and paid out in ${t}: no GBP price within 10 minutes for ${t}`;
        const value = units(t, raw) * p.gbp;
        ev.disps.push({ id: `${ev.id}:w${ev.disps.length}`, eventId: ev.id, token: c, ts: tx.blockTime, date: ev.date, qty: amountIn, proceeds: value });
        ev.acqs.push({ id: `${ev.id}:wa${ev.acqs.length}`, eventId: ev.id, token: t, ts: tx.blockTime, date: ev.date, qty: raw, cost: value });
        tr.posted.set(c, (tr.posted.get(c) ?? 0) - amountIn);
        parts.push(`withdrawn ${units(c, amountIn)} ${c}, sold for ${units(t, raw)} ${t} (paid out in ${t})`);
      }
      return null;
    };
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

    // Jupiter Perps: a transaction is handled by what its events show, not by how it was classified: any decrease =
    // a close; increase or collateral events = open / add; else request closes, else request creations.
    let kind = tx.type;
    const usedPerps = new Set<PerpsEvent>();
    if (PERPS_TYPES.has(tx.type) && tx.perps && !tx.perps.errors.length) {
      const pe = tx.perps.events;
      kind = pe.some((x) => DECREASES.has(x.name)) ? "perps_close"
        : pe.some((x) => INCREASES.has(x.name) || /Collateral/.test(x.name)) ? "perps_open"
        : pe.some((x) => x.name === "ClosePositionRequestEvent") ? "perps_request_cancel"
        : pe.some((x) => REQUEST_CREATES.has(x.name)) ? "perps_tpsl" : tx.type;
    }
    // a perps transaction that moves a coin we do not pool (e.g. an aggregator swapped it into the collateral) cannot be
    // booked: it is held, with SOL, USDC and every coin posted on the wallet (a close paid out in BTC with the fee paid by
    // a keeper moves no pooled coin at all), whether or not its events can be read; it refuses a --commit
    if (PERPS_TYPES.has(tx.type) && unpooled.length) { holdPerps(`${unpooled.join(", ")} moved but is not pooled`); kind = "perps_unpooled"; }
    switch (kind) {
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
        // the fee a wallet or website took, in the coin received (it never reached the wallet; report only)
        const wf = tx.walletFee ? tokenOf(tx.walletFee.symbol) : null, wfRaw = tx.walletFee ? Number(tx.walletFee.raw) : 0;
        // a new coin in the swap: its Coinbase price against the swap's own rate, the fee added back to what was received
        // (the main coin on each side; SOL rent or a network fee beside it is not part of the rate)
        const mainGiven = [...given].sort((x, y) => y.mv - x.mv)[0], mainRec = [...rec].sort((x, y) => y.gbp - x.gbp)[0];
        const rateProblem = mainGiven && mainRec ? crossRate(mainGiven.t, mainGiven.raw, mainRec.t, mainRec.raw + (wf === mainRec.t ? wfRaw : 0), "the swap") : null;
        const problem = priceProblem(missing) ?? (given.length && !rec.length ? "nothing received that can be valued" : null) ?? sProblem ?? rateProblem;
        if (problem) { markIncomplete(problem, tx.link?.role === "swap" ? ["SOL"] : []); break; }
        if (wf && wfRaw > 0) { const p = priceAt(wf, tx.blockTime); ev.walletFee = { token: wf, raw: wfRaw, gbp: p ? units(wf, wfRaw) * p.gbp : null }; }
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
        const pe = perpsEvents();
        if (!pe) break;
        const { closed } = closedOrders(pe);
        const rp = trackRequests(pe);
        if (rp) { markIncomplete(rp); break; }
        const keys = positionsOf(pe);
        if (keys.length !== 1) { markIncomplete(keys.length ? `${keys.length} positions in one transaction: the collateral cannot be split between them` : "no position event in this Jupiter Perps transaction"); break; }
        const key = keys[0]!;
        let tr = trades.get(key);
        let problem: string | null = tr?.incomplete ? `position ${short(key)} is incomplete (${tr.incomplete})` : null;
        // SALE AT OPEN (accountant to confirm): an open, or a keeper's fill of an order, whose pool swap turns the coin paid in
        // into the position's collateral coin. The coin paid in is sold at that moment, at the market value of the coin
        // received after the swap fee; that coin joins the pool at the same value and is what the position holds. One
        // increase with one PoolSwapEvent is supported; anything else is an ERROR that holds.
        const swaps = pe.filter((x) => /Swap/.test(x.name)), incs = pe.filter((x) => INCREASES.has(x.name));
        let sale: { paid: Token; coll: Token; amountIn: number; out: number; after: number; fromOrder: boolean; byWallet: boolean } | null = null;
        for (const e of pe.filter((x) => INCREASES.has(x.name))) {
          if (problem) break;
          const after = big(e.f.sizeUsdAfter), dl = big(e.f.sizeUsd), before = after - dl;
          if (!tr) {
            if (before !== 0n) { problem = `position ${short(key)} was opened before our records (size $${usd(before).toFixed(2)} before this increase)`; break; }
            const n = (tradeSeq.get(key) ?? 0) + 1;
            tradeSeq.set(key, n);
            tr = { key, seq: n, wallet: tx.wallet, label: tx.label, since: ev.date, lastSig: tx.signature, openTime: e.f.time == null ? null : big(e.f.time), size: 0n,
              side: Number(e.f.side), mint: String(e.f.marketMint), collCustody: String(e.f.collCustody ?? ""),
              collCoin: collateralCoinOf(e, String(e.f.marketMint)), posted: new Map(), openFeesUsd: 0, entryNum: 0, entryDen: 0 };
            trades.set(key, tr);
          } else if (tr.size !== before) { problem = `size chain broken on position ${short(key)}: $${usd(before).toFixed(2)} before this increase, $${usd(tr.size).toFixed(2)} tracked`; break; }
          tr.size = after;
          tr.lastSig = tx.signature;
          tr.openFeesUsd += usd(e.f.feesUsd);
          tr.entryNum += usd(e.f.price) * usd(dl); tr.entryDen += usd(dl);
          if (swaps.length) {
            const s = swaps[0]!.f;
            const paidCoin = coinOfCustody(String(s.inCustody), e), collCoin = collateralCoinOf(e, String(e.f.marketMint));
            if (incs.length !== 1 || swaps.length !== 1 || swaps[0]!.name !== "PoolSwapEvent") { problem = `swap at the open not supported (${[...swaps, ...incs].map((x) => x.name).join(", ")})`; break; }
            if (String(s.outCustody) !== String(e.f.collCustody)) { problem = "the swap at the open does not pay into the position's collateral custody"; break; }
            const tColl = tokenOfCoin(collCoin), tPaid = tokenOfCoin(paidCoin);
            // collateral in a coin we do not pool (BTC, ETH, USDT): held, with the trade, until we track that coin
            if (!tColl) { problem = `collateral swapped into ${collCoin}, which we do not track yet (paid in ${paidCoin})`; break; }
            if (!tPaid) { problem = `the coin paid in, ${paidCoin}, is not one we track`; break; }
            const after = Number(big(s.tokensOutNet));
            if (big(e.f.collTokens) !== BigInt(after)) { problem = `the swap gave ${units(tColl, after)} ${tColl} but the position took ${units(tColl, Number(big(e.f.collTokens)))} ${tColl}`; break; }
            // a keeper's fill (IncreasePositionEvent): accounts created were paid by the keeper, not the wallet
            sale = { paid: tPaid, coll: tColl, amountIn: Number(big(s.tokensIn)), out: Number(big(s.tokensOut)), after, fromOrder: false, byWallet: e.name === "InstantIncreasePositionEvent" };
          } else {
            // collateral posted straight in a new coin: its price against Jupiter's own value of that collateral
            const t = tokenOfCoin(collateralCoinOf(e, String(e.f.marketMint))), q = Number(big(e.f.collTokens));
            const rp = t ? usdRate(t, q, usd(e.f.collUsd), "the trade's collateral (Jupiter's value of it)") : null;
            if (rp) { problem = rp; break; }
          }
          // a keeper fill of a request (limit or market order): the escrowed collateral moves into the position
          const rk = e.f.request ? String(e.f.request) : null;
          if (rk) {
            const r = reqs.get(rk), amount = Number(big(e.f.requestCollateral));
            if (!r && amount > 0) { problem = `request ${short(rk)} was created before our records`; break; }
            if (r) {
              r.resolved = true;
              r.closedSig = tx.signature;
              r.trade ??= tr;
              if (r.collateral > 0) {                    // the order's own escrow (SOL or USDC) becomes the position's collateral
                const t = tokenOfMint(r.mint), take = amount > 0 ? amount : r.collateral;
                if (!t) { problem = `order ${short(rk)} escrows ${short(r.mint)}, a coin we do not pool`; break; }
                const h = r.held.get(t) ?? 0;
                if (h < take) { problem = `order ${short(rk)} holds ${units(t, h)} ${t}, the fill takes ${units(t, take)} ${t}: its balance would go below zero`; break; }
                r.held.set(t, h - take);
                if (sale) {                              // the order's money is what the swap at the fill sold
                  if (t !== sale.paid || take !== sale.amountIn) { problem = `order ${short(rk)} gives ${units(t, take)} ${t} but the swap at the fill takes ${units(sale.paid, sale.amountIn)} ${sale.paid}`; break; }
                  sale.fromOrder = true;
                } else tr.posted.set(t, (tr.posted.get(t) ?? 0) + take);
              }
            }
          }
        }
        if (!problem && pe.some((x) => DECREASES.has(x.name) && decreaseSizes(x).removed !== 0n)) problem = "size removed inside an open/collateral transaction";
        if (!problem && !tr) problem = `no open position ${short(key)} for this collateral change`;
        if (problem) { markIncomplete(problem, tr ? [...tr.posted.keys()] : []); if (tr) tr.incomplete ??= problem; break; }
        for (const x of pe) if (INCREASES.has(x.name) || DECREASES.has(x.name)) usedPerps.add(x);
        // orders placed inside this open (e.g. a TP/SL with it): their rent leaves with the trade's collateral
        for (const r of reqs.values()) if (r.sig === tx.signature && !r.resolved) { r.rentInTrade = true; r.trade ??= tr!; }
        // money coming back first returns what the orders closed here held (a filled order's rent); nothing else
        const solBefore = delta.get("SOL") ?? 0;
        returnRent();
        settleClosed(closed);
        const takenByOrders = solBefore - (delta.get("SOL") ?? 0);
        payFor({ order: null, trade: tr! });             // accounts this open created are the trade's
        let saleNote = "";
        if (sale) {
          // SOL beyond the swap must be identified rent: the accounts this transaction created (paid by the wallet; on a
          // keeper's fill, by the keeper) less any rent coming back that no order took. Nothing else; otherwise held.
          const sum = (a?: [string, number][]) => (a ?? []).reduce((sm, [, l]) => sm + l, 0);
          const rent = (sale.byWallet ? sum(tx.perps?.accounts?.created) : 0) - Math.max(0, sum(tx.perps?.accounts?.closed) - takenByOrders);
          const swapSol = !sale.fromOrder && sale.paid === "SOL" ? sale.amountIn : 0;
          const beyond = -(delta.get("SOL") ?? 0) - swapSol, paidOut = -(delta.get(sale.paid) ?? 0);
          let sp: string | null = null;
          if (!sale.fromOrder && sale.paid !== "SOL" && paidOut !== sale.amountIn)
            sp = `swap amount in ${units(sale.paid, sale.amountIn)} ${sale.paid} does not match ${units(sale.paid, paidOut)} ${sale.paid} that left the wallet`;
          else if (beyond !== rent) sp = `${units("SOL", beyond)} SOL left the wallet beyond the swap's ${units("SOL", swapSol)} SOL; the accounts it created hold ${units("SOL", rent)} SOL of rent`;
          // the stored price: never a value read off a rent or fee line rounded to the penny (unitPrice would)
          const p = sp ? null : priceAt(sale.coll, tx.blockTime);
          if (!sp && !p) sp = `no GBP price within 10 minutes for ${sale.coll} (the coin received in the swap at the open)`;
          // the swap's own rate (before its fee) against the Coinbase prices, when a new coin is in it
          if (!sp) sp = crossRate(sale.paid, sale.amountIn, sale.coll, sale.out, "the swap at the open");
          if (sp) { markIncomplete(`sale at open: ${sp}`, [sale.paid, sale.coll, ...tr!.posted.keys()]); tr!.incomplete ??= sp; break; }
          const value = units(sale.coll, sale.after) * p!.gbp;
          ev.disps.push({ id: `${ev.id}:sale`, eventId: ev.id, token: sale.paid, ts: tx.blockTime, date: ev.date, qty: sale.amountIn, proceeds: value });
          ev.acqs.push({ id: `${ev.id}:bought`, eventId: ev.id, token: sale.coll, ts: tx.blockTime, date: ev.date, qty: sale.after, cost: value });
          // the position holds the coin received; the coin paid in is gone (sold), apart from any SOL rent
          if (!sale.fromOrder) delta.set(sale.paid, (delta.get(sale.paid) ?? 0) + sale.amountIn);
          delta.set(sale.coll, (delta.get(sale.coll) ?? 0) - sale.after);
          const sold = `${units(sale.paid, sale.amountIn)} ${sale.paid}`, bought = `${units(sale.coll, sale.after)} ${sale.coll}`;
          perpsSalesAtOpen.push({ eventId: ev.id, date: ev.date, wallet: tx.label, signature: tx.signature, position: key, trade: tr!.seq, sold, bought, soldCoin: sale.paid, proceedsGbp: value });
          saleNote = `${sold} sold at the open for ${bought} (£${value.toFixed(2)}; ${SALE_AT_OPEN_FLAG}); `;
        }
        const parts: string[] = [];
        for (const [t, raw] of delta) if (raw < 0) { tr!.posted.set(t, (tr!.posted.get(t) ?? 0) - raw); parts.push(`posted ${units(t, -raw)} ${t}`); }
        const wp = withdrawBack(tr!, pe, parts);
        if (wp) { markIncomplete(wp, [...tr!.posted.keys()]); tr!.incomplete ??= wp; break; }
        ev.note = `${saleNote}collateral ${parts.join(", ") || "unchanged"} (not a disposal)`;
        break;
      }
      case "perps_tpsl": case "perps_limit_place": case "dca_deposit": {
        if (tx.type !== "dca_deposit") {
          placeRequests(perpsEvents(), tx.type === "perps_close" ? "close request placed (not a close until filled)" : `escrow/rent ${tx.type} (not a disposal)`);
          break;
        }
        {
          // what left the wallet minus what the synced escrow sub-account received = held in escrow-owned accounts (rent)
          const e = escDelta(tx.signature);
          for (const t of new Set<Token>([...delta.keys(), ...e.keys()])) bump(dcaEscrow, t, -(delta.get(t) ?? 0) - (e.get(t) ?? 0));
        }
        ev.note = `escrow/rent ${tx.type} (not a disposal)`;
        break;
      }
      case "perps_request_cancel":
        requestsBack(perpsEvents());
        break;
      case "perps_unpooled":                               // already held (marked incomplete above)
        break;
      case "perps_close": {
        const stock = !!opts.stockPerps?.has(tx.label);
        const pe = perpsEvents();
        if (!pe) break;
        if (!pe.some((x) => DECREASES.has(x.name))) {
          // a close placed as a request is not a close until it is filled: tied to its fill or cancellation by request key
          if (pe.some((x) => REQUEST_CREATES.has(x.name))) { placeRequests(pe, "close request placed (not a close until filled)"); break; }
          if (pe.some((x) => x.name === "ClosePositionRequestEvent")) { requestsBack(pe); break; }
        }
        const { closed } = closedOrders(pe);
        const rp = trackRequests(pe);
        if (rp) { markIncomplete(rp); break; }
        // money coming back first returns what the orders closed IN THIS close held (e.g. an executed TP/SL's rent), and
        // the rent of accounts an order paid for that this close shuts; it never settles any other order; the rest is proceeds
        returnRent();
        settleClosed(closed);
        const d = decreaseOf(pe);
        if (d.problem !== null) {
          markIncomplete(d.problem, d.tr ? [...d.tr.posted.keys()] : []);
          if (d.tr && d.e) {                                 // keep following the position so its later events are flagged too
            const s = decreaseSizes(d.e);
            d.tr.incomplete ??= d.problem; d.tr.size = s.after; d.tr.lastSig = tx.signature;
            if (s.after === 0n) { trades.delete(d.key!); lastClose.set(d.key!, ev); tradeClose.set(d.tr, ev); }
          }
          break;
        }
        const { e, key, tr, s } = d;
        usedPerps.add(e);
        // a new coin paid out (or swapped from the collateral for the payout): its price against the trade's own rate
        {
          const psw = pe.find((x) => x.name === "PoolSwapEvent");
          const cIn = psw ? tokenOfCoin(coinOfCustody(String(psw.f.inCustody), e)) : null, cOut = psw ? tokenOfCoin(coinOfCustody(String(psw.f.outCustody), e)) : null;
          const coll = tokenOfCoin(tr.collCoin);
          const rp = psw && cIn && cOut ? crossRate(cIn, Number(big(psw.f.tokensIn)), cOut, Number(big(psw.f.tokensOut)), "the swap of the payout")
            : coll ? usdRate(coll, Number(big(e.f.paidOutTokens)), usd(e.f.paidOutUsd), "the trade's payout (Jupiter's value of it)") : null;
          if (rp) {
            markIncomplete(rp, [...tr.posted.keys()]);
            tr.incomplete ??= rp; tr.size = s.after; tr.lastSig = tx.signature;
            if (s.after === 0n) { trades.delete(key); lastClose.set(key, ev); tradeClose.set(tr, ev); }
            break;
          }
        }
        if (d.ret) {                                         // collateral taken out with no size removed: a return (or a sale if paid out in another coin)
          const parts: string[] = [];
          const wp = withdrawBack(tr, pe, parts);
          if (wp) { markIncomplete(wp, [...tr.posted.keys()]); tr.incomplete ??= wp; break; }
          ev.note = `collateral from position ${short(key)} (no size removed): ${parts.join(" + ") || "nothing"}${ev.disps.some((x) => !x.id.endsWith(":fee")) ? "" : "; returned, not a sale"}`;
          break;
        }
        const use = new Map([...tr.posted].filter(([, q]) => q > 0).map(([t, q]) => [t, d.full ? q : Math.round(q * d.share)] as [Token, number]));
        const finish = () => {
          for (const [t, q] of use) tr.posted.set(t, (tr.posted.get(t) ?? 0) - q);
          const feeShare = d.full ? tr.openFeesUsd : tr.openFeesUsd * d.sizeShare;
          tr.openFeesUsd -= feeShare;
          tr.size = s.after;
          tr.lastSig = tx.signature;
          if (d.full) trades.delete(key);
          lastClose.set(key, ev);
          tradeClose.set(tr, ev);
          return feeShare;
        };
        const record = (openFees: number) => perpsCloses.push({ eventId: ev.id, date: ev.date, wallet: tx.label, signature: tx.signature, position: key, trade: tr.seq,
          market: marketOf(String(e.f.marketMint ?? tr.mint)), side: sideOf(Number(e.f.side ?? tr.side)), sizeUsd: r6(usd(s.removed)),
          entryPrice: r6(e.f.entryPrice != null ? usd(e.f.entryPrice) : tr.entryDen ? tr.entryNum / tr.entryDen : 0), exitPrice: r6(usd(e.f.price)),
          feesUsd: r6(usd(e.f.feesUsd) + usd(e.f.liqFeeUsd) + openFees), resultBeforeFeesUsd: r6((e.f.profit ? 1 : -1) * usd(e.f.pnlUsd)),
          resultAfterFeesUsd: r6((e.f.profit ? 1 : -1) * usd(e.f.pnlUsd) - (usd(e.f.feesUsd) + usd(e.f.liqFeeUsd) + openFees)), full: d.full, stock, note: PERPS_FLAG,
          collateralCoin: collateralCoinOf(e, tr.mint), paidInCoin: ((paid) => (paid && paid !== collateralCoinOf(e, tr.mint) ? paid : null))(
            // a trade whose coin paid in was sold at the open: that coin; otherwise the coin(s) the position actually holds
            [...new Set(perpsSalesAtOpen.filter((x) => x.position === key && x.trade === tr.seq).map((x) => x.soldCoin))].join("+") || [...use.keys()].join("+")) });
        // a close with no collateral posted cannot be booked: an ERROR that holds it (it used to be printed only)
        if (!use.size) { markIncomplete(`close of position ${short(key)} with no collateral posted`); finish(); break; }
        if (stock) {
          // STOCK perp: a non-crypto derivative. The crypto "collateral disposed at close" rule is NOT applied.
          // Collateral coming back up to the amount used is the owner's own cash returning (no event). Any excess
          // received is acquired at market value and any shortfall disposed of at market value, so the crypto pools
          // stay exact; the derivative P&L itself is reported separately, flagged for the adviser.
          let postedGbp = 0, receivedGbp = 0, k = 0;
          const sTokens = new Set<Token>([...use.keys(), ...[...delta].filter(([, r]) => r > 0).map(([t2]) => t2)]);
          const sMissing: string[] = [...sTokens].filter((t) => !unitPrice(t, tx.blockTime, tx.legs));
          if (fee && !solP) sMissing.push("SOL (network fee)");
          // paid out in a coin other than the collateral: a sale of the collateral only when the pool swap matches exactly
          // (it swaps the position's collateral and pays out exactly what reached the wallet); otherwise held
          const swapProblem = [...delta].filter(([t2, r]) => r > 0 && !use.has(t2)).map(([t2, r]) => {
            const sw = pe.find((x) => x.name === "PoolSwapEvent" && String(x.f.inCustody) === tr.collCustody);
            const out = sw ? Number(big(sw.f.tokensOutNet)) : null;
            return out === r ? null : `stock perp paid out in ${t2}: ${out === null ? `no swap of its ${tr.collCoin} collateral` : `the swap gave ${units(t2, out)} ${t2}`}, the wallet got ${units(t2, r)} ${t2}`;
          }).find((p) => p) ?? null;
          const sProblem = priceProblem(sMissing) ?? swapProblem;
          if (sProblem) { markIncomplete(sProblem, [...use.keys()]); finish(); break; }
          for (const t of sTokens) {
            const p = unitPrice(t, tx.blockTime, tx.legs)!;
            const out = use.get(t) ?? 0, bk = Math.max(0, delta.get(t) ?? 0);
            postedGbp += units(t, out) * p.gbp; receivedGbp += units(t, bk) * p.gbp;
            if (bk > out) ev.acqs.push({ id: `${ev.id}:sa${k++}`, eventId: ev.id, token: t, ts: tx.blockTime, date: ev.date, qty: bk - out, cost: units(t, bk - out) * p.gbp });
            if (out > bk) ev.disps.push({ id: `${ev.id}:sd${k++}`, eventId: ev.id, token: t, ts: tx.blockTime, date: ev.date, qty: out - bk, proceeds: units(t, out - bk) * p.gbp });
          }
          record(finish());
          const pnl = receivedGbp - postedGbp - feeGbp;
          stockPerps.push({ eventId: ev.id, date: ev.date, wallet: tx.label, signature: tx.signature, postedGbp, receivedGbp, pnlGbp: pnl, note: STOCK_PERP_FLAG });
          ev.kind = "stock_perp_close";
          ev.note = `stock perp closed: posted £${postedGbp.toFixed(2)}, received £${receivedGbp.toFixed(2)}, P&L £${pnl.toFixed(2)} (${STOCK_PERP_FLAG})`;
          break;
        }
        const posted = [...use];
        const missing: string[] = [];
        const rec = received(missing);
        const totalRec = rec.reduce((sm, r) => sm + r.gbp, 0);
        // proceeds split across the collateral tokens by their market value at the close
        const mv = posted.map(([t, q]) => ({ t, q, v: (unitPrice(t, tx.blockTime, tx.legs)?.gbp ?? NaN) * units(t, q) }));
        for (const m of mv) if (Number.isNaN(m.v)) missing.push(`${m.t} (collateral)`);
        if (fee && !solP) missing.push("SOL (network fee)");
        // nothing coming back (a liquidation) is a real value of zero, not a missing one
        const cProblem = priceProblem(missing);
        if (cProblem) { markIncomplete(cProblem, posted.map(([t]) => t)); finish(); break; }
        const totalMv = mv.reduce((sm, m) => sm + (Number.isNaN(m.v) ? 0 : m.v), 0);
        mv.forEach((m, k) => ev.disps.push({ id: `${ev.id}:d${k}`, eventId: ev.id, token: m.t, ts: tx.blockTime, date: ev.date, qty: m.q,
          proceeds: (totalRec - feeGbp) * (totalMv > 0 && !Number.isNaN(m.v) ? m.v / totalMv : 1 / mv.length) }));
        addAcqs(rec);
        record(finish());
        const what = `collateral ${posted.map(([t, q]) => `${units(t, q)} ${t}`).join(" + ") || "none"}; received ${rec.map((r) => `${units(r.t, r.raw)} ${r.t}`).join(" + ") || "nothing"}`;
        ev.note = d.full ? `position closed: ${what}` : `position partly closed (${pct(d.share)} of its collateral): ${what}`;
        break;
      }
      case "small_receipt": {
        // a small unrequested SOL receipt (above the dust limit, under 0.001 SOL; ledger/classify.ts): received at market
        // value, labelled, no alert. Anything else moving with it is not that: held.
        const sol = delta.get("SOL") ?? 0;
        if (sol <= 0 || unpooled.length || [...delta].some(([t, r]) => t !== "SOL" && r !== 0)) { markIncomplete("a small receipt that is not only SOL coming in"); break; }
        const p = unitPrice("SOL", tx.blockTime, tx.legs);
        if (!p) { markIncomplete("no GBP price within 10 minutes for SOL (small unrequested receipt)"); break; }
        const cost = units("SOL", sol) * p.gbp;
        ev.acqs.push({ id: `${ev.id}:a0`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: sol, cost });
        ev.note = `small unrequested receipt of ${units("SOL", sol)} SOL, received at market value (£${cost.toFixed(4)}); not a purchase, not a disposal`;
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
      case "no_effect": {
        // not signed by any wallet of ours, no balance of ours changed (ledger/classify.ts): listed, nothing booked. If
        // anything moved after all (a coin, or a fee the wallet paid), it is not that: held, for review
        if ([...delta].some(([, r]) => r !== 0) || unpooled.length || fee) { markIncomplete("classified as no effect, but something of ours moved"); break; }
        noEffect.push(`${tx.signature.slice(0, 8)} ${tx.label}: no effect (not signed by any wallet of ours; no balance of ours changed); nothing booked`);
        ev.note = "no effect on us: nothing booked";
        break;
      }
      case "unknown": {
        // an unrecognised transaction that moved a pooled coin (SOL, USDC or POL, apart from the network fee) is an ERROR
        // and held; one that moved only coins we do not pool, or nothing (spam), is a warning: listed, never silent
        // Held, and its ERROR is never treated as tied to the held event: it always refuses a --commit, and its movement
        // never explains a pool vs holdings mismatch (pool.ts leaves "unknown" events out of the explanation)
        const moved = [...delta].filter(([, r]) => r !== 0);
        // on the accepted list (by full signature): only when it moved nothing at all (no coin, pooled or not, no fee
        // paid by the wallet); otherwise the entry is ignored, flagged, and the transaction is handled as before
        const why = opts.accepted?.get(tx.signature);
        if (why !== undefined && !moved.length && !unpooled.length && !fee && !tx.escrowOf) {
          accepted.push(`${tx.signature.slice(0, 8)} ${tx.label}: ${why} (unknown transaction, moved nothing; on the accepted list)`);
          break;
        }
        if (why !== undefined) warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: accepted list entry ignored: it moved something (only a transaction that moved nothing can be accepted)`);
        if (tx.escrowOf) { markIncomplete("unrecognised escrow transaction (not a fill, funding or withdrawal)"); if (moved.length) { errorEvents[errorEvents.length - 1] = null; ev.incomplete!.noExplain = true; } break; }
        if (moved.length) { markIncomplete(`unrecognised transaction moved ${moved.map(([t, r]) => `${units(t, Math.abs(r))} ${t} ${r < 0 ? "out" : "in"}`).join(", ")}`); errorEvents[errorEvents.length - 1] = null; ev.incomplete!.noExplain = true; break; }
        warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: unknown transaction, ${unpooled.length ? `only ${unpooled.join(", ")} moved (not pooled: spam or an airdrop?)` : "nothing moved"}; not pooled`);
        break;
      }
      default:
        ev.note = `${tx.type} (not a disposal)`;
    }
    // a coin we do not pool, in any other transaction: held when a pooled coin moved with it (that movement cannot be
    // valued as a whole); moving on its own it is listed as a warning (spam, airdrops), never silent, never blocking
    if (unpooled.length && !ev.incomplete && kind !== "unknown") {
      if (pooledMoved()) markIncomplete(`${unpooled.join(", ")} moved but is not pooled`);
      else warnings.push(`${tx.signature.slice(0, 8)} ${tx.label}: ${unpooled.join(", ")} moved but is not pooled (no pooled coin moved: listed, not an error)`);
    }
    // every increase / decrease event must have been used, whatever the transaction was classified as
    if (tx.perps && !ev.incomplete) {
      const unused = tx.perps.events.filter((x) => (INCREASES.has(x.name) || DECREASES.has(x.name)) && !usedPerps.has(x));
      if (unused.length) markIncomplete(`${[...new Set(unused.map((x) => x.name))].join(", ")} not used (handled as ${kind}): an increase or decrease that changes nothing here is not allowed`);
    }
    // a network fee that cannot be valued makes the event incomplete, whatever its type (swaps etc. did so above)
    if (fee && !solP && !ev.incomplete) markIncomplete("no GBP price within 10 minutes for SOL (network fee)");
    if (fee && solP && !ev.incomplete) ev.disps.push({ id: `${ev.id}:fee`, eventId: ev.id, token: "SOL", ts: tx.blockTime, date: ev.date, qty: fee, proceeds: feeGbp });
    events.push(ev);
  }
  recordChange();                                      // the last item's change
  // everything owned = wallet balances + custodial balances + amounts parked in positions / requests / DCA escrow
  const holdings = new Map<Token, number>();
  for (const t of TOKENS) {
    let h = (walletNet.get(t) ?? 0) + (custodial.get(t) ?? 0) + (dcaEscrow.get(t) ?? 0);
    for (const tr of trades.values()) h += tr.posted.get(t) ?? 0;
    for (const r of reqs.values()) h += r.held.get(t) ?? 0;     // money held by orders (escrow and rent), per order
    holdings.set(t, h);
  }
  /** Hold a transaction's event after the fact (it, and what comes after it in those coins): an ERROR, never just printed. */
  const holdAt = (sig: string, reason: string, tokens: string[]) => {
    const e = events.find((x) => x.signature === sig);
    if (e && !e.incomplete) {
      e.incomplete = { reason, tokens };
      e.acqs = []; e.disps = [];
      e.note = `incomplete: needs review - ${reason}; no gain or loss booked`;
    }
    fail(`${sig.slice(0, 8)}: ${e?.kind ?? "order"} incomplete: needs review - ${reason}`, e?.id ?? null);
  };
  // an order that has GONE (filled or cancelled) but did not give back all its money: that money cannot be accounted
  // for, so the transaction that closed the order is an ERROR that holds
  for (const [k, r] of reqs) if (r.resolved) for (const [t, q] of r.held) if (q > 0)
    holdAt(r.closedSig ?? r.sig, `order ${short(k)} (made in ${r.sig.slice(0, 8)}) closed with ${units(t, q)} ${t} not returned to the wallet`, [t]);
  // collateral still posted at the end of our records: listed, never silent
  const perpsOpen: PerpsOpen[] = [...trades.values()].filter((t) => t.size > 0n || [...t.posted.values()].some((q) => q > 0)).map((t) => ({
    position: t.key, trade: t.seq, wallet: t.label, since: t.since, lastSig: t.lastSig,
    posted: [...t.posted].filter(([, q]) => q > 0).map(([tk, q]) => `${units(tk, q)} ${tk}`).join(" + ") || "nothing",
    status: t.incomplete ? `incomplete: ${t.incomplete}` : t.size > 0n ? "open" : "closed, collateral still counted as posted (unresolved)" }));
  // an order still open at the end of our records (a limit order, a take-profit or stop-loss) is normal: WAITING,
  // listed with the money it holds; no ERROR and no hold
  for (const [k, r] of reqs) if (!r.resolved) {
    const money = [...r.held].filter(([, q]) => q > 0).map(([t, q]) => `${units(t, q)} ${t}`).join(" + ") || "nothing";
    perpsNotes.push(`order ${short(k)} (position ${short(r.pos)}, made in ${r.sig.slice(0, 8)}): waiting, holding ${money} (${r.collateral > 0 ? "escrow and rent" : "rent"})`);
  }
  // small unrequested receipts (each still booked at market value): more than 5 in a UK day, or over 0.001 SOL in a UK
  // day in all, is a warning
  const smallByDay = new Map<string, { n: number; raw: number }>();
  for (const e of events) if (e.kind === "small_receipt" && !e.incomplete) {
    const d = smallByDay.get(e.date) ?? { n: 0, raw: 0 };
    d.n++; d.raw += e.acqs.reduce((s, a) => s + a.qty, 0);
    smallByDay.set(e.date, d);
  }
  for (const [day, d] of smallByDay) if (d.n > SMALL_RECEIPTS_PER_DAY || d.raw > SMALL_RECEIPTS_SOL_PER_DAY)
    warnings.push(`small unrequested receipts on ${day}: ${d.n}, ${units("SOL", d.raw)} SOL in all (${[d.n > SMALL_RECEIPTS_PER_DAY ? `more than ${SMALL_RECEIPTS_PER_DAY} in a day` : "",
      d.raw > SMALL_RECEIPTS_SOL_PER_DAY ? "over 0.001 SOL in a day" : ""].filter(Boolean).join(", ")}): review who is sending them`);
  return { events, warnings, errors, errorEvents, holdings, stockPerps, perpsCloses, perpsOpen, perpsNotes, perpsSalesAtOpen, accepted, noEffect };
}
