// Made-up Jupiter Perps events for tests, in the form src/ledger/perps-events.ts returns them (Ledgerform's own field
// names). Keys are made-up strings and amounts are round test values; the mints and the stablecoin custody accounts
// are Jupiter's and Solana's public ones. USD amounts have 6 decimals.
import type { PerpsEvent } from "./ledger/perps-events.js";
import type { TxRow } from "./pool/events.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT_T = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Jupiter's public custody accounts for USDC and USDT collateral (pool accounts, not wallets). */
export const USDC_CUSTODY = "G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa";
export const USDT_CUSTODY = "4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk";
/** The wallet ptx() uses by default; events say it owns the position unless told otherwise. */
export const KIT_WALLET = "SynPerpsWallet";
const big = (n: number | bigint) => BigInt(n);
const T = 1797600000;

/** The same events, owned by another wallet. */
export const ownedBy = (owner: string, events: PerpsEvent[]): PerpsEvent[] => events.map((e) => ({ ...e, f: { ...e.f, owner } }));

/** An increase: instant (by the wallet), or filled by the keeper from a request. */
export function inc(o: { pos: string; sizeAfter: number; sizeDelta: number; collUsd?: number; collTok?: number; price?: number; fee?: number; side?: number;
  mint?: string; openTime?: number; owner?: string; request?: string; keeper?: boolean; collCustody?: string; requestMint?: string }): PerpsEvent {
  const mint = o.mint ?? SOL_MINT;
  const f: Record<string, unknown> = { position: o.pos, side: o.side ?? 1, marketCustody: `custody-${mint}`, collCustody: o.collCustody ?? `custody-${mint}`,
    sizeUsdAfter: big(o.sizeAfter), marketMint: mint, owner: o.owner ?? KIT_WALLET, pool: "pool", sizeUsd: big(o.sizeDelta),
    collUsd: big(o.collUsd ?? Math.floor(o.sizeDelta / 2)), collTokens: big(o.collTok ?? 0), price: big(o.price ?? 150_000_000), slippagePrice: 0n,
    feeTokens: 0n, feesUsd: big(o.fee ?? 50_000), time: big(o.openTime ?? T), referrer: null, openCloseFeeUsd: 0n, borrowFeeUsd: 0n, impactFeeUsd: 0n };
  if (o.keeper) Object.assign(f, { request: o.request ?? "req", requestMint: o.requestMint ?? mint, change: 1, requestKind: 1, requestCollateral: big(o.collTok ?? 0) });
  return { name: o.keeper ? "IncreasePositionEvent" : "InstantIncreasePositionEvent", f };
}

/** A pool swap: `amountIn` of the receiving custody's coin became `afterFees` of the dispensing custody's coin. A custody
 *  "custody-<mint>" stands for that market's own custody, as in inc(). */
export function poolSwap(o: { receiving: string; dispensing: string; amountIn: number | bigint; afterFees: number | bigint; fee?: number | bigint; owner?: string }): PerpsEvent {
  return { name: "PoolSwapEvent", f: { inCustody: o.receiving, outCustody: o.dispensing, pool: "pool", tokensIn: big(o.amountIn),
    tokensOut: big(o.afterFees) + big(o.fee ?? 0), usdValue: 0n, tokensOutNet: big(o.afterFees), feeRate: 15n, owner: o.owner ?? KIT_WALLET, destination: "acct" } };
}

/** A decrease: instant (by the wallet), or by the keeper (e.g. a TP/SL). sizeAfter 0 = a full close. */
export function dec(o: { pos: string; sizeAfter: number; sizeDelta: number; collBefore: number; collAfter: number; pnl?: number; profit?: boolean; price?: number;
  entry?: number; fee?: number; side?: number; mint?: string; openTime?: number; owner?: string; keeper?: boolean; request?: string; payout?: number;
  collCustody?: string; payoutMint?: string }): PerpsEvent {
  // what the program pays out = collateral before - after + result - fees; override to test the check
  const payout = o.payout ?? o.collBefore - o.collAfter + ((o.profit ?? true) ? 1 : -1) * (o.pnl ?? 0) - (o.fee ?? 60_000);
  const mint = o.mint ?? SOL_MINT;
  const f: Record<string, unknown> = { position: o.pos, side: o.side ?? 1, marketCustody: `custody-${mint}`, collCustody: o.collCustody ?? `custody-${mint}`,
    sizeUsdAfter: big(o.sizeAfter), marketMint: mint, profit: o.profit ?? true, pnlUsd: big(o.pnl ?? 0), owner: o.owner ?? KIT_WALLET, pool: "pool",
    sizeUsd: big(o.sizeDelta), paidOutUsd: big(Math.max(0, payout)), paidOutTokens: 0n, price: big(o.price ?? 155_000_000), slippagePrice: 0n, feesUsd: big(o.fee ?? 60_000),
    time: big(o.openTime ?? T), referrer: null, openCloseFeeUsd: 0n, borrowFeeUsd: 0n, impactFeeUsd: 0n,
    collUsdBefore: big(o.collBefore), collUsdAfter: big(o.collAfter), positionOpened: big(o.openTime ?? T), entryPrice: big(o.entry ?? 150_000_000) };
  if (o.keeper) Object.assign(f, { request: o.request ?? "req", requestMint: SOL_MINT, change: 2, requestKind: 2 });
  else f.payoutMint = o.payoutMint ?? mint;
  return { name: o.keeper ? "DecreasePositionEvent" : "InstantDecreasePositionEvent", f };
}

/** A liquidation: nothing comes back. */
export function liq(o: { pos: string; sizeBefore: number; collBefore: number; pnl: number; price?: number; entry?: number; openTime?: number }): PerpsEvent {
  return { name: "LiquidateFullPositionEvent", f: { position: o.pos, side: 1, marketCustody: `custody-${SOL_MINT}`, collCustody: `custody-${SOL_MINT}`,
    collMint: SOL_MINT, marketMint: SOL_MINT, sizeUsd: big(o.sizeBefore), profit: false, pnlUsd: big(o.pnl), owner: KIT_WALLET, pool: "pool",
    paidOutUsd: 0n, paidOutTokens: 0n, price: big(o.price ?? 100_000_000), feesUsd: 0n, liqFeeUsd: 0n, time: big(o.openTime ?? T), openCloseFeeUsd: 0n,
    borrowFeeUsd: 0n, impactFeeUsd: 0n, collUsdBefore: big(o.collBefore), collUsdAfter: 0n, positionOpened: big(o.openTime ?? T), entryPrice: big(o.entry ?? 150_000_000) } };
}

/** A TP/SL request placed (its rent is held until the request closes). */
export function tpsl(pos: string, request: string): PerpsEvent {
  return { name: "InstantCreateTpslEvent", f: { owner: KIT_WALLET, pool: "pool", position: pos, side: 1, marketMint: SOL_MINT, marketCustody: `custody-${SOL_MINT}`,
    collCustody: `custody-${SOL_MINT}`, request, requestMint: SOL_MINT, sizeUsd: 0n, collateral: 0n, whole: true, time: big(T) } };
}
/** A limit order placed, with `collateralLamports` of the collateral coin held by the order. */
export function limitOrder(pos: string, request: string, collateralLamports: number, mint = SOL_MINT, o: { side?: number; collCustody?: string } = {}): PerpsEvent {
  return { name: "InstantCreateLimitOrderEvent", f: { owner: KIT_WALLET, pool: "pool", position: pos, side: o.side ?? 1, marketMint: SOL_MINT, marketCustody: `custody-${SOL_MINT}`,
    collMint: mint, collCustody: o.collCustody ?? `custody-${mint}`, request, requestMint: mint, sizeUsd: 100_000_000n, collateral: big(collateralLamports), time: big(T) } };
}
/** A request closed (filled, or cancelled); createdAt = the request's creation time the program appends. */
export function closeReq(request: string, amount = 0, executed = false, createdAt?: number): PerpsEvent {
  return { name: "ClosePositionRequestEvent", f: { whole: null, done: executed, change: 1, requestKind: 1, side: 1, request, owner: KIT_WALLET, mint: SOL_MINT, amount: big(amount),
    ...(createdAt === undefined ? {} : { requestCreated: big(createdAt) }) } };
}
/** A request placed through the request flow (change 1 = an increase with collateral held by the request, 2 = a decrease). */
export function createReq(pos: string, request: string, change: 1 | 2, collateral = 0): PerpsEvent {
  return { name: "CreatePositionRequestEvent", f: { owner: KIT_WALLET, pool: "pool", position: pos, side: 1, marketMint: SOL_MINT, marketCustody: `custody-${SOL_MINT}`,
    collMint: SOL_MINT, collCustody: `custody-${SOL_MINT}`, request, requestMint: SOL_MINT, sizeUsd: 0n, collateral: big(collateral),
    slippagePrice: null, minOut: null, preSwap: null, change, time: big(T), referrer: null } };
}

/** A TxRow carrying Perps events. legs: [symbol, change in base units, GBP value]. */
let n = 0;
export function ptx(type: string, ts: number, legs: [string, bigint, number | null][], events: PerpsEvent[], o0: Partial<TxRow> = {}): TxRow {
  const o = Object.fromEntries(Object.entries(o0).filter(([k, v]) => v !== undefined || k === "perps")) as Partial<TxRow>;
  return { signature: o.signature ?? `SynPerps${String(n++).padStart(6, "0")}`, wallet: o.wallet ?? KIT_WALLET, label: o.label ?? "PERPS", type, blockTime: ts,
    feeLamports: 5000, walletPaidFee: false, legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })), perps: { events, errors: [] }, ...o };
}
