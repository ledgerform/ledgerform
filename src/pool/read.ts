// Read ledger.db into pooling inputs (read-only).
import type { DatabaseSync } from "node:sqlite";
import { INDIVIDUALS_NOTICE } from "../notice.js";
import { PROGRAMS } from "../ledger/config.js";
import { ownRentPaid } from "../ledger/extract.js";
import { PERPS_PROGRAM, perpsEventsOf } from "../ledger/perps-events.js";
import { type PriceRow, quoteFor } from "../ledger/prices.js";
import type { Token } from "./cgt.js";
import { coinOfMint } from "./coins.js";
import type { ManualRow, PriceAt, TxRow } from "./events.js";

const NATIVE_MINT = "So11111111111111111111111111111111111111112";

/** Accounts (other than the wallet) a successful transaction CREATED (SOL balance from 0) or CLOSED (balance to 0), with
 *  their lamports: the rent paid and the rent coming back, so each refund can go to whoever paid that account. Token
 *  accounts the wallet itself owns (ownCreated / ownClosed) are kept apart: their rent is still the wallet's money. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rentAccounts(raw: any, wallet: string): { created: [string, number][]; closed: [string, number][]; ownCreated: [string, number][]; ownClosed: [string, number][] } {
  const out = { created: [] as [string, number][], closed: [] as [string, number][], ownCreated: [] as [string, number][], ownClosed: [] as [string, number][] };
  if (!raw?.meta || raw.meta.err) return out;
  const keys: string[] = [...(raw.transaction?.message?.accountKeys ?? []).map((k: { pubkey?: string } | string) => (typeof k === "string" ? k : k.pubkey ?? "")),
    ...(raw.meta.loadedAddresses?.writable ?? []), ...(raw.meta.loadedAddresses?.readonly ?? [])];
  const pre: number[] = raw.meta.preBalances ?? [], post: number[] = raw.meta.postBalances ?? [];
  // token accounts the wallet itself owns (its wrapped SOL account, its USDC account): their rent is its own money
  // A wrapped SOL account's lamports are its rent PLUS the wrapped SOL inside it; the wrapped SOL is already a movement
  // (wSOL), so only the rent counts here.
  type TB = { accountIndex: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } };
  const own = new Set<number>(), wrapped = { pre: new Map<number, number>(), post: new Map<number, number>() };
  for (const [side, list] of [["pre", raw.meta.preTokenBalances ?? []], ["post", raw.meta.postTokenBalances ?? []]] as ["pre" | "post", TB[]][])
    for (const b of list) {
      if (b.owner === wallet) own.add(b.accountIndex);
      if (b.mint === NATIVE_MINT) wrapped[side].set(b.accountIndex, Number(b.uiTokenAmount?.amount ?? 0));
    }
  keys.forEach((k, i) => {
    if (k === wallet || pre[i] === undefined || post[i] === undefined) return;
    if (pre[i] === 0 && post[i]! > 0) (own.has(i) ? out.ownCreated : out.created).push([k, post[i]! - (own.has(i) ? wrapped.post.get(i) ?? 0 : 0)]);
    else if (pre[i]! > 0 && post[i] === 0) (own.has(i) ? out.ownClosed : out.closed).push([k, pre[i]! - (own.has(i) ? wrapped.pre.get(i) ?? 0 : 0)]);
  });
  return out;
}

export function readTxs(db: DatabaseSync): TxRow[] {
  // wallets.parent (escrow sub-accounts) is added by the ledger run; a database not yet migrated simply has no escrows
  const hasParent = (db.prepare("PRAGMA table_info(wallets)").all() as { name: string }[]).some((c) => c.name === "parent");
  const parentCol = hasParent ? "w.parent" : "NULL";
  const hasLink = (db.prepare("PRAGMA table_info(classifications)").all() as { name: string }[]).some((c) => c.name === "link");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = db.prepare(`SELECT t.signature, t.wallet, COALESCE(p.label, w.label) AS label, w.owner, ${parentCol} AS parent, c.type, ${hasLink ? "c.link" : "NULL"} AS link, t.block_time, t.fee_lamports, t.fee_payer, t.programs
    FROM transactions t JOIN wallets w ON w.address = t.wallet LEFT JOIN wallets p ON p.address = ${parentCol}
    JOIN classifications c ON c.signature = t.signature AND c.wallet = t.wallet
    ORDER BY t.block_time, t.signature`).all() as any[];
  // each leg's stored GBP value is used only if the candle behind it is within 10 minutes of the transaction
  const hasRaw = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw_tx'").all() as unknown[]).length > 0;
  const rawOf = hasRaw ? db.prepare("SELECT json FROM raw_tx WHERE signature = ?") : null;
  const extraCols = priceExtraCols(db);
  const legs = db.prepare(`SELECT m.mint, m.symbol, m.delta_raw, m.gbp_value, p.ts AS p_ts, p.sol_gbp, p.usdc_gbp, ${extraCols} p.source AS p_source
    FROM movements m LEFT JOIN prices p ON p.ts = m.price_ts WHERE m.signature = ? AND m.wallet = ?`);
  return rows.map((r) => {
    if (r.owner !== "personal") throw new Error(`wallet ${r.label} is marked ${r.owner}: refused. ${INDIVIDUALS_NOTICE}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ls = (legs.all(r.signature, r.wallet) as any[]).map((l) => {
      // the coin by its exact mint (a row stored under an older label is still recognised); any other mint keeps its symbol
      const coin = coinOfMint(l.mint);
      const tok = coin && coin !== "POL" ? coin : null;
      const symbol = tok && l.symbol !== "wSOL" ? tok : l.symbol as string;
      const q = tok && l.p_ts != null ? quoteFor(priceRowOf({ ...l, ts: l.p_ts, source: l.p_source }), tok, Number(r.block_time)) : null;
      const ok = l.gbp_value !== null && q !== null;
      return { symbol, deltaRaw: BigInt(l.delta_raw), gbp: ok ? Number(l.gbp_value) : null,
        ...(q ? { priceSource: `${q.source} (${q.ageMin} min away)` } : {}) };
    });
    // a swap: the fee the wallet or website took (the coin received, paid to an account that did nothing else)
    let walletFee: TxRow["walletFee"];
    if (r.type === "swap" && rawOf) {
      const raw = rawOf.get(r.signature) as { json: string } | undefined;
      const f = raw ? walletSwapFee(JSON.parse(raw.json), r.wallet) : null;
      if (f) walletFee = { symbol: coinOfMint(f.mint) ?? f.mint.slice(0, 6), raw: f.raw };
    }
    // Jupiter Perps: the transaction's events, read from the stored raw transaction (ledger/perps-events.ts)
    let perps: TxRow["perps"];
    if (String(r.programs ?? "").includes(PERPS_PROGRAM)) {
      const raw = rawOf ? rawOf.get(r.signature) as { json: string } | undefined : undefined;
      if (raw) {
        const j = JSON.parse(raw.json);
        perps = { ...perpsEventsOf(j), accounts: rentAccounts(j, r.wallet) };
      } else perps = { events: [], errors: ["raw transaction not stored: Jupiter Perps events cannot be read"] };
    }
    // any other transaction: the wallet's own token accounts it closed (one a perps transaction created is followed)
    let ownClosed: [string, number][] | undefined, ownCreated: [string, number][] | undefined;
    if (!perps && rawOf) {
      const raw = rawOf.get(r.signature) as { json: string } | undefined;
      const j = raw ? JSON.parse(raw.json) : null;
      const oc = j ? rentAccounts(j, r.wallet).ownClosed : [];
      if (oc.length) ownClosed = oc;
      // a Jupiter order-engine swap: rent the wallet itself paid for its own new token accounts is still its
      // money, not SOL sold (followed like a perps transaction's own accounts, so it is not income when it comes back)
      const mine = j && r.type === "swap" && String(r.programs ?? "").includes(PROGRAMS.jupiterOrderEngine) ? ownRentPaid(j, r.wallet) : [];
      if (mine.length) ownCreated = mine;
    }
    return { signature: r.signature, wallet: r.wallet, label: r.label, type: r.type, blockTime: Number(r.block_time), ...(perps ? { perps } : {}), ...(ownClosed ? { ownClosed } : {}),
      ...(ownCreated ? { ownCreated } : {}),
      ...(walletFee ? { walletFee } : {}),
      feeLamports: Number(r.fee_lamports), walletPaidFee: r.fee_payer === r.wallet, legs: ls, escrowOf: r.parent ?? undefined,
      ...(r.link ? { link: JSON.parse(r.link) } : {}) };
  });
}

export function readManual(db: DatabaseSync): ManualRow[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (db.prepare("SELECT id, owner, kind, ts, asset, amount, cost_gbp, consideration_gbp, location, reference FROM manual_entries ORDER BY ts").all() as any[]).map((m) => {
    if (m.owner !== "personal") throw new Error(`manual entry ${m.id} is marked ${m.owner}: refused. ${INDIVIDUALS_NOTICE}`);
    return { id: m.id, kind: m.kind, ts: Number(m.ts), asset: m.asset, amount: m.amount, costGbp: m.cost_gbp === null ? null : Number(m.cost_gbp), location: m.location,
      considerationGbp: m.consideration_gbp === null ? null : Number(m.consideration_gbp), reference: m.reference ?? null };
  });
}

/** The stored price row of the transaction's OWN minute (each trade from its own minute's candle; a
 *  neighbouring minute's row is never used, even when nearer), used only if its candle is within 10 minutes of `ts`;
 *  the source records the candle and how many minutes away it was. No row for that minute: no price (held as missing).
 *  The ledger run stores a row for the minute of every transaction it values. */
export function priceLookup(db: DatabaseSync): PriceAt {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ps = new Map((db.prepare(`SELECT ts, sol_gbp, usdc_gbp, ${priceExtraCols(db)} source FROM prices ORDER BY ts`).all() as any[]).map((p) => [p.ts, p]));
  return (token: Token, ts: number) => {
    if (token === "POL") return null;                      // POL is never given a market price here
    const p = ps.get(ts - (ts % 60));
    const q = p ? quoteFor(priceRowOf(p), token, ts) : null;
    return q ? { gbp: q.gbp, source: `${q.source} (${q.ageMin} min away)` } : null;
  };
}

/** "p.btc_gbp, p.eth_gbp, p.usdt_gbp," when the prices table has them (a database the ledger run has not yet opened
 *  since the new coins were added does not), else nothing. */
function priceExtraCols(db: DatabaseSync): string {
  const cols = new Set((db.prepare("PRAGMA table_info(prices)").all() as { name: string }[]).map((c) => c.name));
  return ["btc_gbp", "eth_gbp", "usdt_gbp"].filter((c) => cols.has(c)).map((c) => `${c},`).join(" ");
}
/** a stored price row (snake_case columns) as a PriceRow */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const priceRowOf = (p: any): PriceRow => ({ ts: p.ts, solUsd: null, solGbp: p.sol_gbp ?? null, usdcGbp: p.usdc_gbp ?? null, gbpUsd: null, source: p.source ?? "",
  btcGbp: p.btc_gbp ?? null, ethGbp: p.eth_gbp ?? null, usdtGbp: p.usdt_gbp ?? null });

/** The fee a wallet or website (not the exchange route) took from a swap, in the coin the wallet received: that coin
 *  paid to accounts whose owners changed nothing else in the transaction, when everything that left the route in that
 *  coin is exactly what the wallet received plus those payments. Otherwise null (no fee, or one that cannot be told
 *  apart from the route, e.g. a route that passes through the coin received). Base units. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function walletSwapFee(raw: any, wallet: string): { mint: string; raw: bigint } | null {
  if (!raw?.meta || raw.meta.err) return null;
  type TB = { accountIndex: number; owner?: string; mint: string; uiTokenAmount?: { amount?: string } };
  const acc = new Map<number, { owner: string; mint: string; delta: bigint }>();
  for (const [sign, list] of [[-1n, raw.meta.preTokenBalances ?? []], [1n, raw.meta.postTokenBalances ?? []]] as [bigint, TB[]][])
    for (const b of list) {
      const a = acc.get(b.accountIndex) ?? { owner: b.owner ?? "", mint: b.mint, delta: 0n };
      a.delta += sign * BigInt(b.uiTokenAmount?.amount ?? "0");
      acc.set(b.accountIndex, a);
    }
  const moved = [...acc.values()].filter((a) => a.delta !== 0n);
  const got = new Map<string, bigint>();
  for (const a of moved) if (a.owner === wallet) got.set(a.mint, (got.get(a.mint) ?? 0n) + a.delta);
  const received = [...got].filter(([, d]) => d > 0n);
  if (received.length !== 1) return null;
  const [mint, toWallet] = received[0]!;
  const others = moved.filter((a) => a.owner !== wallet && a.mint === mint);
  const changesBy = new Map<string, number>();
  for (const a of moved) changesBy.set(a.owner, (changesBy.get(a.owner) ?? 0) + 1);
  const credits = others.filter((a) => a.delta > 0n);
  if (!credits.length || credits.some((a) => changesBy.get(a.owner) !== 1)) return null;
  const fee = credits.reduce((s, a) => s + a.delta, 0n);
  const out = others.filter((a) => a.delta < 0n).reduce((s, a) => s - a.delta, 0n);
  return out === toWallet + fee ? { mint, raw: fee } : null;
}
