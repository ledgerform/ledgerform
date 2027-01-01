// GBP prices at a given minute from public candle APIs, with fallbacks. The source used is recorded.
//   SOL_GBP : Coinbase SOL-GBP 1m -> Kraken SOLGBP 1m -> Coinbase SOL-USD / Kraken GBPUSD 1m
//   USDC_GBP: Coinbase USDC-GBP 1m -> Kraken USDCGBP 1m -> 1 / Kraken GBPUSD 1m
//   SOL_USD : Coinbase SOL-USD 1m (informational)
// A price is never used if any part of its candle is more than MAX_PRICE_AGE_MIN minutes from the transaction, so
// Kraken hourly and daily candles are never used. A missing price says which kind it is:
//   <KEY>=none(unreachable:…)   a source could not be reached (connection error, timeout, HTTP 429/5xx after retries):
//                               a price may well exist; the next run asks again
//   <KEY>=none(no_candle…)      every source answered and none had a candle within 10 minutes
// Either way the pooling treats the event as incomplete, and the ledger run retries every missing price.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;
/** Spacing between calls and the retry back-off (tests shorten them). */
export const PRICE_FETCH = { gapMs: 350, retryMs: 1500 };
/** Thrown when the run's price-retry time limit is reached before a call: recorded as "not tried", not "unreachable". */
class TimeLimit extends Error {}
let deadline = Infinity;

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    if (Date.now() >= deadline) throw new TimeLimit("time_limit");
    const wait = lastCall + PRICE_FETCH.gapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const res = await fetch(url, { headers: { "User-Agent": "ledgerform" }, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      if (attempt >= 3 || e instanceof TimeLimit) throw e;
      await sleep(PRICE_FETCH.retryMs * (attempt + 1));
    }
  }
}

interface Quote { price: number; source: string }

export const MAX_PRICE_AGE_MIN = 10;

/** Minutes between a transaction and the FAR end of the candle(s) a source names ("<venue>:<pair>:<n>m@<start>");
 *  for a derived price, the worst of its parts. null if the source names no candle (e.g. "none"). */
export function candleAgeMin(source: string, ts: number): number | null {
  let worst: number | null = null;
  for (const [, iv, start] of source.matchAll(/(\d+)m@(\d+)/g)) {
    const a = Number(start), b = a + Number(iv) * 60;
    const d = Math.max(Math.abs(ts - a), Math.abs(ts - b)) / 60;
    worst = Math.max(worst ?? 0, Math.round(d * 10) / 10);
  }
  return worst;
}
const fresh = (q: Quote | null, ts: number, rejected: string[]): Quote | null => {
  if (!q) return null;
  const age = candleAgeMin(q.source, ts);
  if (age !== null && age <= MAX_PRICE_AGE_MIN) return q;
  rejected.push(`${q.source}(${age}min)`);
  return null;
};

/** Coinbase Exchange candles [time, low, high, open, close, volume]; close of the minute, else nearest within 10 min. */
async function coinbase(product: string, minute: number): Promise<Quote | null> {
  for (const span of [60, MAX_PRICE_AGE_MIN * 60]) {
    const start = minute - (span === 60 ? 0 : span), end = minute + span;
    const rows = (await getJson(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60&start=${start}&end=${end}`)) as number[][] | null;
    if (!Array.isArray(rows) || !rows.length) continue;
    const best = rows.reduce((a, b) => (Math.abs(b[0]! - minute) < Math.abs(a[0]! - minute) ? b : a));
    return { price: best[4]!, source: `coinbase:${product}:1m@${best[0]}` };
  }
  return null;
}

/** Kraken OHLC [time, open, high, low, close, vwap, volume, count]: the 1m candle of that minute only. Kraken's 1m
 *  history covers ~12 h, so older times have no Kraken price (its 60m and daily candles are too coarse to use). */
async function kraken(pair: string, minute: number): Promise<Quote | null> {
  if (Date.now() / 1000 - minute > 11 * 3600) return null;
  const j = (await getJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=1&since=${minute - 60}`)) as
    { error: string[]; result?: Record<string, unknown> } | null;
  const rows = j?.result ? (Object.values(j.result).find(Array.isArray) as (string | number)[][] | undefined) : undefined;
  if (!rows?.length) return null;
  // the candle of that minute, else the nearest one (which the 10-minute check then accepts or rejects)
  const row = rows.reduce((x, y) => (Math.abs(Number(y[0]) - minute) < Math.abs(Number(x[0]) - minute) ? y : x));
  return { price: Number(row[4]), source: `kraken:${pair}:1m@${row[0]}` };
}

/** A stored price row. BTC, ETH and USDT are only present when they were asked for. */
export interface PriceRow { ts: number; solUsd: number | null; solGbp: number | null; usdcGbp: number | null; gbpUsd: number | null; source: string;
  btcGbp?: number | null; ethGbp?: number | null; usdtGbp?: number | null }
/** Coins with a GBP price in a price row. */
export type PricedCoin = "SOL" | "USDC" | "BTC" | "ETH" | "USDT";
/** BTC, ETH and USDT: Coinbase one-minute GBP candles only (BTC-GBP, ETH-GBP, USDT-GBP), no fallback. */
export type ExtraCoin = "BTC" | "ETH" | "USDT";
export const EXTRA_COINS: ExtraCoin[] = ["BTC", "ETH", "USDT"];
/** the source key of a coin's GBP price ("BTC_GBP=coinbase:BTC-GBP:1m@…") */
export const priceKey = (c: PricedCoin) => `${c}_GBP`;
/** a coin's GBP price in a row (null or missing = none) */
export const gbpOf = (p: PriceRow, c: PricedCoin): number | null =>
  (c === "SOL" ? p.solGbp : c === "USDC" ? p.usdcGbp : c === "BTC" ? p.btcGbp : c === "ETH" ? p.ethGbp : p.usdtGbp) ?? null;
/** a copy of the row with a coin's GBP price set */
export const withGbp = (p: PriceRow, c: PricedCoin, v: number | null): PriceRow =>
  ({ ...p, ...(c === "SOL" ? { solGbp: v } : c === "USDC" ? { usdcGbp: v } : c === "BTC" ? { btcGbp: v } : c === "ETH" ? { ethGbp: v } : { usdtGbp: v }) });

/** Prices at a minute. `until` (epoch ms): no call is started after it; what is left is recorded "not tried". `coins`:
 *  the extra coins (BTC, ETH, USDT) to ask for as well; SOL and USDC are always asked for. */
export async function pricesAt(ts: number, until = Infinity, coins: ExtraCoin[] = []): Promise<PriceRow> {
  deadline = until;
  try { return await pricesAtMinute(ts, coins); } finally { deadline = Infinity; }
}

async function pricesAtMinute(ts: number, coins: ExtraCoin[]): Promise<PriceRow> {
  const minute = ts - (ts % 60);
  const sources: string[] = [];
  const rej: Record<string, string[]> = { SOL_USD: [], SOL_GBP: [], USDC_GBP: [], GBPUSD: [], BTC_GBP: [], ETH_GBP: [], USDT_GBP: [] };
  const down: Record<string, string[]> = { SOL_USD: [], SOL_GBP: [], USDC_GBP: [], GBPUSD: [], BTC_GBP: [], ETH_GBP: [], USDT_GBP: [] };
  const late: Record<string, boolean> = {};
  /** a source that cannot be reached is recorded, not thrown: the run goes on and the next run asks again */
  const reach = async (key: string, what: string, f: () => Promise<Quote | null>): Promise<Quote | null> => {
    try { return await f(); } catch (e) { if (e instanceof TimeLimit) { late[key] = true; return null; } down[key]!.push(`${what}:${(e as Error).message}`.replace(/[\s,()]+/g, "_")); return null; }
  };
  const note = (key: string, q: Quote | null, deps: string[]) => {
    if (q) return sources.push(`${key}=${q.source}`);
    const failed = deps.flatMap((k) => down[k]!);
    sources.push(failed.length ? `${key}=none(unreachable:${failed.join(";")})`
      : deps.some((k) => late[k]) ? `${key}=none(not_tried:time_limit)`
      : `${key}=none(no_candle_within_${MAX_PRICE_AGE_MIN}_min${rej[key]!.length ? `;rejected:${rej[key]!.join(";")}` : ""})`);
  };
  const solUsd = fresh(await reach("SOL_USD", "coinbase_SOL-USD", () => coinbase("SOL-USD", minute)), minute, rej.SOL_USD!);
  note("SOL_USD", solUsd, ["SOL_USD"]);

  let fxTried = false, gbpUsd: Quote | null = null;
  const fx = async () => {
    if (!fxTried) { fxTried = true; gbpUsd = fresh(await reach("GBPUSD", "kraken_GBPUSD", () => kraken("GBPUSD", minute)), minute, rej.GBPUSD!); }
    return gbpUsd as Quote | null;
  };

  let solGbp = fresh(await reach("SOL_GBP", "coinbase_SOL-GBP", () => coinbase("SOL-GBP", minute)), minute, rej.SOL_GBP!)
    ?? fresh(await reach("SOL_GBP", "kraken_SOLGBP", () => kraken("SOLGBP", minute)), minute, rej.SOL_GBP!);
  if (!solGbp && solUsd) { const f = await fx(); if (f) solGbp = { price: solUsd.price / f.price, source: `derived:${solUsd.source}/${f.source}` }; }
  note("SOL_GBP", solGbp, ["SOL_GBP", "SOL_USD", "GBPUSD"]);

  let usdcGbp = fresh(await reach("USDC_GBP", "coinbase_USDC-GBP", () => coinbase("USDC-GBP", minute)), minute, rej.USDC_GBP!)
    ?? fresh(await reach("USDC_GBP", "kraken_USDCGBP", () => kraken("USDCGBP", minute)), minute, rej.USDC_GBP!);
  if (!usdcGbp) { const f = await fx(); if (f) usdcGbp = { price: 1 / f.price, source: `derived:1/${f.source}` }; }
  note("USDC_GBP", usdcGbp, ["USDC_GBP", "GBPUSD"]);

  // BTC, ETH, USDT: Coinbase one-minute GBP candles only, the same 10-minute limit
  const extra: Partial<Record<ExtraCoin, number | null>> = {};
  for (const c of [...new Set(coins)]) {
    const key = priceKey(c);
    const q = fresh(await reach(key, `coinbase_${c}-GBP`, () => coinbase(`${c}-GBP`, minute)), minute, rej[key]!);
    note(key, q, [key]);
    extra[c] = q?.price ?? null;
  }

  return {
    ts: minute,
    solUsd: solUsd?.price ?? null,
    solGbp: solGbp?.price ?? null,
    usdcGbp: usdcGbp?.price ?? null,
    gbpUsd: (gbpUsd as Quote | null)?.price ?? null,
    ...("BTC" in extra ? { btcGbp: extra.BTC } : {}), ...("ETH" in extra ? { ethGbp: extra.ETH } : {}), ...("USDT" in extra ? { usdtGbp: extra.USDT } : {}),
    source: sources.join(" "),
  };
}

const partOf = (p: PriceRow, key: string) => new RegExp(`(?:^|\\s)${key}=(\\S+)`).exec(p.source)?.[1];

/** Whether a stored price row has the coin's GBP price, or which kind of missing it is (never asked = "no price"). */
export function priceStatus(p: PriceRow, token: PricedCoin): "ok" | "unreachable" | "no price" | "not tried" {
  const part = partOf(p, priceKey(token));
  if (part?.startsWith("none(unreachable")) return "unreachable";
  if (part?.startsWith("none(not_tried")) return "not tried";
  return gbpOf(p, token) == null || !part || part.startsWith("none") ? "no price" : "ok";
}

/** The GBP price of a coin from a stored price row, only if its candle is within MAX_PRICE_AGE_MIN of `ts`
 *  (the transaction time). The source names the candle; ageMin is how many minutes away it was. */
export function quoteFor(p: PriceRow, token: PricedCoin, ts: number): { gbp: number; source: string; ageMin: number } | null {
  const gbp = gbpOf(p, token);
  const key = priceKey(token);
  const src = partOf(p, key);
  if (gbp == null || !src || src.startsWith("none")) return null;
  const ageMin = candleAgeMin(src, ts);
  if (ageMin === null || ageMin > MAX_PRICE_AGE_MIN) return null;
  return { gbp: Number(gbp), source: src, ageMin };
}
