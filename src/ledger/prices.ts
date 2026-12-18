// GBP prices at a given minute from public candle APIs, with fallbacks. The source used is recorded.
//   SOL_GBP : Coinbase SOL-GBP 1m -> Kraken SOLGBP -> Coinbase SOL-USD / GBPUSD
//   USDC_GBP: Coinbase USDC-GBP 1m -> Kraken USDCGBP -> 1 / GBPUSD
//   SOL_USD : Coinbase SOL-USD 1m (informational)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0;

async function getJson(url: string): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + 350 - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const res = await fetch(url, { headers: { "User-Agent": "ledgerform" }, signal: AbortSignal.timeout(20_000) });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) return null;
      return await res.json();
    } catch (e) {
      if (attempt >= 3) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}

interface Quote { price: number; source: string }

/** Coinbase Exchange candles [time, low, high, open, close, volume]; close of the minute, else nearest within 15 min. */
async function coinbase(product: string, minute: number): Promise<Quote | null> {
  for (const span of [60, 900]) {
    const start = minute - (span === 60 ? 0 : span), end = minute + span;
    const rows = (await getJson(`https://api.exchange.coinbase.com/products/${product}/candles?granularity=60&start=${start}&end=${end}`)) as number[][] | null;
    if (!Array.isArray(rows) || !rows.length) continue;
    const best = rows.reduce((a, b) => (Math.abs(b[0]! - minute) < Math.abs(a[0]! - minute) ? b : a));
    return { price: best[4]!, source: `coinbase:${product}:1m@${best[0]}` };
  }
  return null;
}

/** Kraken OHLC [time, open, high, low, close, vwap, volume, count]; 1m only covers ~12 h, so older times use 60m then 1440m. */
async function kraken(pair: string, minute: number): Promise<Quote | null> {
  const age = Date.now() / 1000 - minute;
  for (const interval of [1, 60, 1440]) {
    if (interval === 1 && age > 11 * 3600) continue;
    if (interval === 60 && age > 29 * 86400) continue;
    const j = (await getJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${interval}&since=${minute - interval * 60}`)) as
      { error: string[]; result?: Record<string, unknown> } | null;
    const rows = j?.result ? (Object.values(j.result).find(Array.isArray) as (string | number)[][] | undefined) : undefined;
    if (!rows?.length) continue;
    const bucket = minute - (minute % (interval * 60));
    const row = rows.find((r) => Number(r[0]) === bucket) ?? rows[0]!;
    return { price: Number(row[4]), source: `kraken:${pair}:${interval}m@${row[0]}` };
  }
  return null;
}

export interface PriceRow { ts: number; solUsd: number | null; solGbp: number | null; usdcGbp: number | null; gbpUsd: number | null; source: string }

export async function pricesAt(ts: number): Promise<PriceRow> {
  const minute = ts - (ts % 60);
  const sources: string[] = [];
  const solUsd = await coinbase("SOL-USD", minute);
  if (solUsd) sources.push(`SOL_USD=${solUsd.source}`);

  let gbpUsd: Quote | null = null;
  const fx = async () => (gbpUsd ??= await kraken("GBPUSD", minute));

  let solGbp = (await coinbase("SOL-GBP", minute)) ?? (await kraken("SOLGBP", minute));
  if (!solGbp && solUsd && (await fx())) solGbp = { price: solUsd.price / gbpUsd!.price, source: `derived:${solUsd.source}/${gbpUsd!.source}` };
  if (solGbp) sources.push(`SOL_GBP=${solGbp.source}`);

  let usdcGbp = (await coinbase("USDC-GBP", minute)) ?? (await kraken("USDCGBP", minute));
  if (!usdcGbp && (await fx())) usdcGbp = { price: 1 / gbpUsd!.price, source: `derived:1/${gbpUsd!.source}` };
  if (usdcGbp) sources.push(`USDC_GBP=${usdcGbp.source}`);

  return {
    ts: minute,
    solUsd: solUsd?.price ?? null,
    solGbp: solGbp?.price ?? null,
    usdcGbp: usdcGbp?.price ?? null,
    gbpUsd: (gbpUsd as Quote | null)?.price ?? null,
    source: sources.join(" "),
  };
}
