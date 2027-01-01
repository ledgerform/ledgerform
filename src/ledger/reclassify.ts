// Stored transactions still classified "unknown" are classified again on every ledger run, from their stored raw
// transaction (no refetch), so a rule added later (e.g. small unrequested receipts) applies to them
// without a full --reclassify. Only rows whose type changes are saved again (and "no effect" rows whose reason now reads
// differently: their wording is updated); anything else is left as it is.
// Rows stored as "no effect", and Jupiter order-engine swaps, are classified again too: both rules were
// narrowed (no effect only for known spam; a swap unknown if the coin given came back up on an account of ours), so a
// row saved under the older rule is re-judged the same way.
import { classify, type Context } from "./classify.js";
import { PROGRAMS } from "./config.js";
import type { Ledger } from "./db.js";
import { extract } from "./extract.js";

/** Classify again the stored unknown rows, "no effect" rows and Jupiter order-engine swaps; returns how many changed type.
 *  `stats.reworded`: how many "no effect" rows kept their type but had their wording brought up to date. */
export function recheckUnknowns(ledger: Ledger, ctx: Context, stats: { reworded: number } = { reworded: 0 }): number {
  const rows = ledger.db.prepare(`SELECT c.signature, c.wallet FROM classifications c WHERE c.type IN ('unknown', 'no_effect')
    OR (c.type = 'swap' AND instr(' ' || c.programs || ' ', ' ' || ? || ' ') > 0)`).all(PROGRAMS.jupiterOrderEngine) as { signature: string; wallet: string }[];
  const before = new Map((ledger.db.prepare("SELECT signature, wallet, type, rule FROM classifications").all() as { signature: string; wallet: string; type: string; rule: string }[])
    .map((r) => [`${r.signature}|${r.wallet}`, r]));
  let changed = 0;
  for (const r of rows) {
    const raw = ledger.raw(r.signature);
    if (!raw) continue;
    const x = extract(raw, r.wallet);
    const c = classify(x, ctx);
    const was = before.get(`${r.signature}|${r.wallet}`);
    if (c.type === was?.type) {
      // a "no effect" row whose reason now reads differently: its stored wording is brought up to date (type unchanged)
      if (c.type === "no_effect" && c.rule !== was.rule) { ledger.saveClassification(x.signature, x.wallet, c); stats.reworded++; }
      continue;
    }
    ledger.saveTx(x, c);
    changed++;
  }
  return changed;
}

/** Judge again, in slot order, every stored transaction (of any wallet) whose raw transaction names one of `addresses`
 *  (e.g. order escrows learned in this run), so a first run gives the same answer as a second. Saves a row only when
 *  its type, rule or notes change; returns how many changed. */
export function rejudgeTouching(ledger: Ledger, ctx: Context, addresses: string[]): number {
  if (!addresses.length) return 0;
  const want = new Set(addresses);
  const rows = ledger.db.prepare(`SELECT t.signature, t.wallet, c.type, c.rule, c.notes FROM transactions t JOIN classifications c USING (signature, wallet)
    ORDER BY t.slot, t.signature`).all() as { signature: string; wallet: string; type: string; rule: string; notes: string | null }[];
  let changed = 0;
  for (const r of rows) {
    const raw = ledger.raw(r.signature) as { transaction?: { message?: { accountKeys?: ({ pubkey: string } | string)[] } } } | null;
    const keys = (raw?.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === "string" ? k : k.pubkey));
    if (!keys.some((k) => want.has(k))) continue;
    const x = extract(raw, r.wallet);
    const c = classify(x, ctx);
    if (c.type === r.type && c.rule === r.rule && (c.notes ?? null) === (r.notes ?? null)) continue;
    ledger.saveTx(x, c);
    changed++;
  }
  return changed;
}
