// GBP value of each SOL / USDC / BTC / ETH / USDT movement, from a price within 10 minutes of its transaction. Missing
// values are retried on EVERY run (a stored price row that lacks the price is fetched again, once per minute per run),
// within a time budget of PRICE_RETRY_BUDGET_MS per run in total; whatever is left when it runs out is recorded "not
// tried: time limit" and asked again next run, newest first. A retry only FILLS GAPS: a stored price that is still valid
// is never replaced or blanked out. A stored price whose candle is more than 10 minutes from the transaction is NOT
// valid: it counts as missing (its movement is valued again) and a valid fresh price replaces it.
// Each missing value is counted as "unreachable" (a source could not be reached: a price may exist), "no price" (every
// source answered, none within 10 minutes) or "not tried" (time limit). Coins other than SOL, wSOL, USDC, BTC, ETH and
// USDT (exact mints, pool/coins.ts) have no price source here and are not priced.
// BTC, ETH and USDT are asked for only where needed: a transaction that moved one, or a Jupiter Perps transaction whose
// events name its custody or mint (e.g. SOL swapped into BTC at a perps open: only SOL left the wallet, but the BTC
// received is valued at its price).
import { coinOfMint, JUPITER_CUSTODIES, MINT_DECIMALS } from "../pool/coins.js";
import type { Ledger } from "./db.js";
import { PROGRAMS } from "./config.js";
import { type PerpsEvent, perpsEventsOf } from "./perps-events.js";
import { type ExtraCoin, gbpOf, type PriceRow, type PricedCoin, priceKey, priceStatus, quoteFor, withGbp } from "./prices.js";

export const PRICE_RETRY_BUDGET_MS = 5 * 60_000;
const tokOf = (mint: string): PricedCoin | null => { const c = coinOfMint(mint); return c === "POL" ? null : c; };
const isExtra = (c: PricedCoin): c is ExtraCoin => c === "BTC" || c === "ETH" || c === "USDT";
export interface Valuation { valued: number; missing: number; unreachable: number; noPrice: number; notTried: number }

/** The coins a transaction needs a GBP price for: the coins its movements moved (by mint), and the coins its Jupiter
 *  Perps events name as money (a swap's two custodies, the position's collateral custody or mint, an order's coin, the
 *  coin asked for at a close). The market traded is not money: a BTC short paid in USDC needs no BTC price. Pure. */
export function coinsForTx(mints: string[], events: PerpsEvent[]): PricedCoin[] {
  const out = new Set<PricedCoin>();
  for (const m of mints) { const c = tokOf(m); if (c) out.add(c); }
  for (const e of events) for (const k of ["inCustody", "outCustody", "collCustody", "requestMint", "collMint", "payoutMint"]) {
    const v = e.f[k];
    if (typeof v !== "string") continue;
    const c = JUPITER_CUSTODIES[v] ?? coinOfMint(v);
    if (c && c !== "POL") out.add(c);
  }
  return [...out];
}

const partsOf = (source: string) => new Map(source.split(/\s+/).filter((s) => s.includes("=")).map((s) => [s.slice(0, s.indexOf("=")), s] as [string, string]));
const has = (parts: Map<string, string>, key: string, v: number | null) => v != null && !!parts.get(key) && !parts.get(key)!.slice(key.length + 1).startsWith("none");

/** Fill the gaps of a stored row from a fetched one, for a transaction at `ts`. A price the stored row has that is
 *  valid for `ts` (within 10 minutes) is kept as it is (value and source); a gap, or a price more than 10 minutes away,
 *  takes the fetched value, or the fetched status ("unreachable", "no candle", …) if it is still missing. A coin the
 *  fetch did not ask for keeps what the stored row has. */
export function fillGaps(stored: PriceRow | null, fetched: PriceRow, ts: number): PriceRow {
  if (!stored) return fetched;
  const sp = partsOf(stored.source), fp = partsOf(fetched.source);
  let out: PriceRow = { ...stored };
  const valid = (c: PricedCoin) => has(sp, priceKey(c), gbpOf(stored, c)) && !!quoteFor(stored, c, ts);
  const pick = (key: string, sv: number | null, fv: number | null, ok: boolean): number | null => {
    if (ok) return sv;
    if (!fp.has(key)) return sv;                    // not asked this time: keep what is stored
    sp.set(key, fp.get(key)!);
    return has(fp, key, fv) ? fv : null;
  };
  out.solUsd = pick("SOL_USD", stored.solUsd, fetched.solUsd, has(sp, "SOL_USD", stored.solUsd));
  for (const c of ["SOL", "USDC", "BTC", "ETH", "USDT"] as PricedCoin[]) out = withGbp(out, c, pick(priceKey(c), gbpOf(stored, c), gbpOf(fetched, c), valid(c)));
  out.gbpUsd = stored.gbpUsd ?? fetched.gbpUsd;
  out.source = [...sp.values()].join(" ");
  return out;
}

/** The line for the run's short summary. */
export function valuationLine(v: Valuation): string {
  return v.missing ? `Missing GBP prices: ${v.missing} (${v.unreachable} unreachable, ${v.noPrice} no price, ${v.notTried} not tried: time limit); retried next run.`
    : "Missing GBP prices: 0.";
}

export async function valueMovements(ledger: Ledger, fetchPrice: (ts: number, until: number, coins?: ExtraCoin[]) => Promise<PriceRow>,
  opts: { budgetMs?: number; now?: () => number } = {}): Promise<Valuation> {
  const now = opts.now ?? Date.now, budget = opts.budgetMs ?? PRICE_RETRY_BUDGET_MS, start = now();
  const v: Valuation = { valued: 0, missing: 0, unreachable: 0, noPrice: 0, notTried: 0 };
  const all = ledger.db.prepare(`SELECT m.signature, m.wallet, m.mint, m.delta_raw, m.decimals, m.price_ts, m.gbp_value, t.block_time, t.programs FROM movements m
    JOIN transactions t USING (signature, wallet) ORDER BY t.block_time DESC, m.signature, m.mint`).all() as
    { signature: string; wallet: string; mint: string; delta_raw: string; decimals: number | null; price_ts: number | null; gbp_value: number | null; block_time: number; programs: string }[];
  // the coins each transaction needs a price for (its movements, and its perps events' custodies and mints)
  const hasRaw = (ledger.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'raw_tx'").all() as unknown[]).length > 0;
  const rawOf = hasRaw ? ledger.db.prepare("SELECT json FROM raw_tx WHERE signature = ?") : null;
  const need = new Map<string, PricedCoin[]>();
  const needOf = (r: (typeof all)[number]) => {
    let n = need.get(r.signature);
    if (n) return n;
    let events: PerpsEvent[] = [];
    if (String(r.programs ?? "").includes(PROGRAMS.jupiterPerps) && rawOf) {
      const raw = rawOf.get(r.signature) as { json: string } | undefined;
      if (raw) try { events = perpsEventsOf(JSON.parse(raw.json)).events; } catch { /* unreadable: the pool holds it */ }
    }
    n = coinsForTx(all.filter((x) => x.signature === r.signature).map((x) => x.mint), events);
    need.set(r.signature, n);
    return n;
  };
  const valid = (p: PriceRow | null, c: PricedCoin, ts: number) => !!(p && quoteFor(p, c, ts));
  // missing = no value yet, or a value from a stored price that is not within 10 minutes, or a price the transaction
  // needs (BTC, ETH, USDT) that is not stored within 10 minutes; newest first
  const rows = all.filter((r) => {
    const tok = tokOf(r.mint);
    if (r.gbp_value === null) return true;
    const p = tok ? ledger.priceAt(r.block_time) : null;
    return !!tok && (!valid(p, tok, r.block_time) || needOf(r).filter(isExtra).some((c) => !valid(p, c, r.block_time)));
  });
  const fetched = new Set<number>(), skipped = new Set<number>();     // minutes asked / not asked (time limit) this run
  for (const r of rows) {
    const tok = tokOf(r.mint), minute = r.block_time - (r.block_time % 60), decimals = r.decimals ?? MINT_DECIMALS[r.mint] ?? null;
    if (!tok || decimals === null) {                         // no price source for this token: recorded once, not retried
      if (r.price_ts === null) { ledger.setValue(r.signature, r.wallet, r.mint, null, minute); v.missing++; }
      continue;
    }
    let p = ledger.priceAt(r.block_time);
    // every extra coin any transaction in this minute needs
    const extras = [...new Set(rows.filter((x) => x.block_time - (x.block_time % 60) === minute).flatMap((x) => needOf(x)).filter(isExtra))];
    const lacking = !valid(p, tok, r.block_time) || extras.some((c) => !valid(p, c, r.block_time));
    if (lacking && !fetched.has(minute)) {
      if (skipped.has(minute) || now() - start >= budget) {
        skipped.add(minute);
        if (!p) {                                            // keep a record that it was not tried (asked again next run)
          const nt = `none(not_tried:time_limit_${budget / 60_000}_min)`;
          p = { ts: minute, solUsd: null, solGbp: null, usdcGbp: null, gbpUsd: null, source: `SOL_GBP=${nt} USDC_GBP=${nt}` };
          ledger.savePrice(p);
        }
        if (!valid(p, tok, r.block_time)) {
          ledger.setValue(r.signature, r.wallet, r.mint, null, minute);
          v.missing++; v.notTried++;
          continue;
        }
      } else {
        p = fillGaps(p, await fetchPrice(r.block_time, opts.now ? Infinity : start + budget, extras), r.block_time);   // no call starts after the limit
        ledger.savePrice(p);
        fetched.add(minute);
      }
    }
    const q = p ? quoteFor(p, tok, r.block_time) : null;
    const gbp = q ? Math.round((Number(r.delta_raw) / 10 ** decimals) * q.gbp * 100) / 100 : null;
    ledger.setValue(r.signature, r.wallet, r.mint, gbp, minute);
    if (gbp !== null) { v.valued++; continue; }
    v.missing++;
    const st = p ? priceStatus(p, tok) : "no price";
    if (st === "unreachable") v.unreachable++; else if (st === "not tried") v.notTried++; else v.noPrice++;
  }
  return v;
}
