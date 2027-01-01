// GBP value of each SOL / USDC movement, from a price within 10 minutes of its transaction. Missing values are retried
// on EVERY run (a stored price row that lacks the price is fetched again, once per minute per run), within a time budget
// of PRICE_RETRY_BUDGET_MS per run in total; whatever is left when it runs out is recorded "not tried: time limit" and
// asked again next run, newest first. A retry only FILLS GAPS: a stored price that is still valid is never replaced or
// blanked out. A stored price whose candle is more than 10 minutes from the transaction is NOT valid: it counts as
// missing (its movement is valued again) and a valid fresh price replaces it.
// Each missing value is counted as "unreachable" (a source could not be reached: a price may exist), "no price" (every
// source answered, none within 10 minutes) or "not tried" (time limit). Tokens other than SOL, wSOL and USDC have no
// price source here and are not priced.
import { NATIVE_SOL, USDC_MINT, WSOL_MINT } from "./config.js";
import type { Ledger } from "./db.js";
import { type PriceRow, priceStatus, quoteFor } from "./prices.js";

export const PRICE_RETRY_BUDGET_MS = 5 * 60_000;
type Tok = "SOL" | "USDC";
const tokOf = (mint: string): Tok | null => (mint === NATIVE_SOL || mint === WSOL_MINT ? "SOL" : mint === USDC_MINT ? "USDC" : null);
export interface Valuation { valued: number; missing: number; unreachable: number; noPrice: number; notTried: number }

const partsOf = (source: string) => new Map(source.split(/\s+/).filter((s) => s.includes("=")).map((s) => [s.slice(0, s.indexOf("=")), s] as [string, string]));
const has = (parts: Map<string, string>, key: string, v: number | null) => v != null && !!parts.get(key) && !parts.get(key)!.slice(key.length + 1).startsWith("none");

/** Fill the gaps of a stored row from a fetched one, for a transaction at `ts`. A price the stored row has that is
 *  valid for `ts` (within 10 minutes) is kept as it is (value and source); a gap, or a price more than 10 minutes away,
 *  takes the fetched value, or the fetched status ("unreachable", "no candle", …) if it is still missing. */
export function fillGaps(stored: PriceRow | null, fetched: PriceRow, ts: number): PriceRow {
  if (!stored) return fetched;
  const sp = partsOf(stored.source), fp = partsOf(fetched.source);
  const out: PriceRow = { ...stored };
  const valid = (key: string, sv: number | null) => has(sp, key, sv) && (key === "SOL_USD" || !!quoteFor(stored, key === "SOL_GBP" ? "SOL" : "USDC", ts));
  const pick = (key: string, sv: number | null, fv: number | null): number | null => {
    if (valid(key, sv)) return sv;
    if (fp.has(key)) sp.set(key, fp.get(key)!);
    return has(fp, key, fv) ? fv : null;
  };
  out.solUsd = pick("SOL_USD", stored.solUsd, fetched.solUsd);
  out.solGbp = pick("SOL_GBP", stored.solGbp, fetched.solGbp);
  out.usdcGbp = pick("USDC_GBP", stored.usdcGbp, fetched.usdcGbp);
  out.gbpUsd = stored.gbpUsd ?? fetched.gbpUsd;
  out.source = [...sp.values()].join(" ");
  return out;
}

/** The line for the run's short summary. */
export function valuationLine(v: Valuation): string {
  return v.missing ? `Missing GBP prices: ${v.missing} (${v.unreachable} unreachable, ${v.noPrice} no price, ${v.notTried} not tried: time limit); retried next run.`
    : "Missing GBP prices: 0.";
}

export async function valueMovements(ledger: Ledger, fetchPrice: (ts: number, until: number) => Promise<PriceRow>,
  opts: { budgetMs?: number; now?: () => number } = {}): Promise<Valuation> {
  const now = opts.now ?? Date.now, budget = opts.budgetMs ?? PRICE_RETRY_BUDGET_MS, start = now();
  const v: Valuation = { valued: 0, missing: 0, unreachable: 0, noPrice: 0, notTried: 0 };
  // missing = no value yet, or a value from a stored price that is not within 10 minutes; newest first
  const all = ledger.db.prepare(`SELECT m.signature, m.wallet, m.mint, m.delta_raw, m.decimals, m.price_ts, m.gbp_value, t.block_time FROM movements m
    JOIN transactions t USING (signature, wallet) ORDER BY t.block_time DESC, m.signature, m.mint`).all() as
    { signature: string; wallet: string; mint: string; delta_raw: string; decimals: number | null; price_ts: number | null; gbp_value: number | null; block_time: number }[];
  const rows = all.filter((r) => {
    if (r.gbp_value === null) return true;
    const tok = tokOf(r.mint), p = tok ? ledger.priceAt(r.block_time) : null;
    return !!tok && !(p && quoteFor(p, tok, r.block_time));
  });
  const fetched = new Set<number>(), skipped = new Set<number>();     // minutes asked / not asked (time limit) this run
  for (const r of rows) {
    const tok = tokOf(r.mint), minute = r.block_time - (r.block_time % 60);
    if (!tok || r.decimals === null) {                       // no price source for this token: recorded once, not retried
      if (r.price_ts === null) { ledger.setValue(r.signature, r.wallet, r.mint, null, minute); v.missing++; }
      continue;
    }
    let p = ledger.priceAt(r.block_time);
    if (!(p && quoteFor(p, tok, r.block_time)) && !fetched.has(minute)) {
      if (skipped.has(minute) || now() - start >= budget) {
        skipped.add(minute);
        if (!p) {                                            // keep a record that it was not tried (asked again next run)
          const nt = `none(not_tried:time_limit_${budget / 60_000}_min)`;
          p = { ts: minute, solUsd: null, solGbp: null, usdcGbp: null, gbpUsd: null, source: `SOL_GBP=${nt} USDC_GBP=${nt}` };
          ledger.savePrice(p);
        }
        ledger.setValue(r.signature, r.wallet, r.mint, null, minute);
        v.missing++; v.notTried++;
        continue;
      }
      p = fillGaps(p, await fetchPrice(r.block_time, opts.now ? Infinity : start + budget), r.block_time);   // no call starts after the limit
      ledger.savePrice(p);
      fetched.add(minute);
    }
    const q = p ? quoteFor(p, tok, r.block_time) : null;
    const gbp = q ? Math.round((Number(r.delta_raw) / 10 ** r.decimals) * q.gbp * 100) / 100 : null;
    ledger.setValue(r.signature, r.wallet, r.mint, gbp, minute);
    if (gbp !== null) { v.valued++; continue; }
    v.missing++;
    const st = p ? priceStatus(p, tok) : "no price";
    if (st === "unreachable") v.unreachable++; else if (st === "not tried") v.notTried++; else v.noPrice++;
  }
  return v;
}
