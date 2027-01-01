// Jupiter Perps, per POSITION (pure). The events (ledger/perps-events.ts) say which position account each action
// belongs to, its size before/after (USD, 6 decimals), its collateral before/after and its result. One position
// account (fixed by owner, market, collateral and side) is reused for every trade with the same settings, so a TRADE
// runs from an increase into an empty position to the decrease that takes it back to size 0.
// Quantities of collateral stay as today: the tokens that left the wallet when the position was opened or increased.
import type { PerpsEvent } from "../ledger/perps-events.js";
import type { Token } from "./cgt.js";

export const PERPS_FLAG = "treatment to be confirmed by an accountant";
/** A partial close's payout must equal collateral before - after + result - fees within this (USD, 6 decimals = $0.01). */
export const PAYOUT_TOLERANCE = 10_000n;
/** A close-request's request creation time must be within this of the transaction that created the request (seconds). */
export const REQUEST_TIME_TOLERANCE_S = 60;

export const INCREASES = new Set(["InstantIncreasePositionEvent", "IncreasePositionEvent"]);
export const DECREASES = new Set(["InstantDecreasePositionEvent", "DecreasePositionEvent", "LiquidateFullPositionEvent"]);
export const REQUEST_CREATES = new Set(["InstantCreateTpslEvent", "InstantCreateLimitOrderEvent", "CreatePositionRequestEvent"]);
/** Events that move nothing by themselves (their effect is in the wallet's movements or another event). */
export const NEUTRAL = new Set(["PoolSwapEvent", "PoolSwapExactOutEvent", "IncreasePositionPreSwapEvent", "DecreasePositionPostSwapEvent", "InstantUpdateTpslEvent"]);

export interface Trade {
  key: string; seq: number; wallet: string; label: string; since: string; lastSig: string; openTime: bigint | null; size: bigint; side: number; mint: string;
  /** the position's collateral custody and coin (from its first increase), to recognise a swap of that collateral */
  collCustody: string; collCoin: string;
  posted: Map<Token, number>; openFeesUsd: number; entryNum: number; entryDen: number; incomplete?: string;
}
/** A request (TP/SL, limit or market order, close request) = an ORDER: what it escrowed, when and in which trade it was
 *  made, and the money it holds per coin (its escrow plus the rent it paid). rentInTrade: it was placed inside an open,
 *  so its rent left with the trade's collateral and comes back to that trade. */
export interface Req {
  key: string; pos: string; wallet: string; collateral: number; mint: string; sig: string; resolved: boolean; createdAt: number; trade: Trade | null; change: number;
  held: Map<Token, number>; rentInTrade: boolean;
  /** the transaction that filled or cancelled it (null while it is waiting) */
  closedSig: string | null;
}
/** The pooled token for a coin name, or null if we do not pool it. */
export const tokenOfCoin = (coin: string): Token | null => (coin === "SOL" ? "SOL" : coin === "USDC" ? "USDC" : null);
export interface PerpsClose {
  eventId: string; date: string; wallet: string; signature: string; position: string; trade: number; market: string; side: string;
  sizeUsd: number; entryPrice: number; exitPrice: number; feesUsd: number; resultBeforeFeesUsd: number; resultAfterFeesUsd: number;
  full: boolean; stock: boolean; note: string;
  /** The position's collateral coin; and the coin(s) paid in for it when different (collateral swapped at the open). */
  collateralCoin: string; paidInCoin: string | null;
}
/** A perps open (or a keeper's fill of an order) that swapped the coin paid in into the position's collateral coin: the
 *  coin paid in was sold at that moment (treatment: accountant to confirm). Quantities as text in coin units, e.g. "20 USDC". */
export interface SaleAtOpen {
  eventId: string; date: string; wallet: string; signature: string; position: string; trade: number;
  sold: string; bought: string; soldCoin: string; proceedsGbp: number;
}
export const SALE_AT_OPEN_FLAG = "sale at open: accountant to confirm";
/** Collateral still posted at the end of our records (the position is open, or its later history is missing). */
export interface PerpsOpen { position: string; trade: number; wallet: string; posted: string; since: string; lastSig: string; status: string }

const MARKETS: Record<string, string> = {
  So11111111111111111111111111111111111111112: "SOL",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "BTC",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "ETH",
};
export const marketOf = (mint: string) => MARKETS[mint] ?? `mint ${mint.slice(0, 6)}…`;
/** Transaction types the classifier gives Perps activity; such transactions are then handled by their events. */
export const PERPS_TYPES = new Set(["perps_open", "perps_collateral", "perps_close", "perps_tpsl", "perps_limit_place", "perps_request_cancel"]);
/** Collateral custodies of Jupiter Perps (shorts post stablecoin collateral): Jupiter's public pool accounts. */
const CUSTODY_COIN: Record<string, string> = {
  "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz": "SOL",
  G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa: "USDC",
  "4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk": "USDT",
};
/** The position's collateral coin: the market's own coin when collateral and market share a custody (a long),
 *  else the collateral custody's coin. */
export function collateralCoinOf(e: PerpsEvent, mint: string): string {
  const cc = String(e.f.collCustody ?? ""), mc = String(e.f.marketCustody ?? "");
  if (cc && cc === mc) return marketOf(String(e.f.marketMint ?? mint));
  return CUSTODY_COIN[cc] ?? (cc ? `custody ${short(cc)}` : "unknown");
}
/** The coin a custody holds, for a swap inside an open: the position's own market custody is the market's coin, others
 *  by the custody table (Jupiter's public custody accounts). */
export function coinOfCustody(custody: string, increase: PerpsEvent): string {
  if (custody === String(increase.f.marketCustody ?? "")) return marketOf(String(increase.f.marketMint ?? ""));
  return CUSTODY_COIN[custody] ?? `custody ${short(custody)}`;
}
export const sideOf = (s: number) => (s === 1 ? "long" : s === 2 ? "short" : `side ${s}`);
export const tokenOfMint = (mint: string): Token | null =>
  mint === "So11111111111111111111111111111111111111112" ? "SOL" : mint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" ? "USDC" : null;
export const usd = (v: unknown) => Number(v ?? 0) / 1e6;
export const big = (v: unknown) => (typeof v === "bigint" ? v : BigInt(Number(v ?? 0)));
export const short = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`;
export const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/** The position keys an action touches (increase / decrease / collateral events). */
export function positionsOf(events: PerpsEvent[]): string[] {
  return [...new Set(events.filter((e) => INCREASES.has(e.name) || DECREASES.has(e.name) || /Collateral/.test(e.name)).map((e) => String(e.f.position)))];
}

/** Size before and after, and size removed, of a decrease (a liquidation takes the whole size). */
export function decreaseSizes(e: PerpsEvent): { before: bigint; after: bigint; removed: bigint } {
  if (e.name === "LiquidateFullPositionEvent") return { before: big(e.f.sizeUsdAfter), after: 0n, removed: big(e.f.sizeUsdAfter) };
  const after = big(e.f.sizeUsdAfter), removed = big(e.f.sizeUsd);
  return { before: after + removed, after, removed };
}

/** Share of the position's collateral a decrease used, from the event's own collateral before/after. On a PARTIAL
 *  close the payout must equal collateral before - after + result - fees (the event's own figures; exact on every real
 *  close) within $0.01, otherwise problem is set. The share of size removed is reported but never blocks a close. */
export function closeShare(e: PerpsEvent): { share: number; sizeShare: number; full: boolean; problem: string | null } {
  const { before, after, removed } = decreaseSizes(e);
  const full = after === 0n;
  const sizeShare = before > 0n ? Number(removed) / Number(before) : 0;
  if (full) return { share: 1, sizeShare, full, problem: null };
  const cb = big(e.f.collUsdBefore), ca = big(e.f.collUsdAfter);
  if (cb <= 0n) return { share: sizeShare, sizeShare, full, problem: "the event gives no collateral before the close" };
  const expected = cb - ca + (e.f.profit ? 1n : -1n) * big(e.f.pnlUsd) - big(e.f.feesUsd), payout = big(e.f.paidOutUsd);
  const diff = payout > expected ? payout - expected : expected - payout;
  const problem = diff > PAYOUT_TOLERANCE
    ? `payout $${usd(payout).toFixed(2)} vs collateral before - after + result - fees $${usd(expected).toFixed(2)}: more than $0.01 apart` : null;
  return { share: Number(cb - ca) / Number(cb), sizeShare, full, problem };
}
