// Stored transactions still classified "unknown" are classified again on every ledger run, from their stored raw
// transaction (no refetch), so a rule added later (e.g. small unrequested receipts) applies to them
// without a full --reclassify. Only rows whose type changes are saved again; anything else is left as it is.
import { classify, type Context } from "./classify.js";
import type { Ledger } from "./db.js";
import { extract } from "./extract.js";

/** Classify the stored unknown rows again; returns how many changed type. */
export function recheckUnknowns(ledger: Ledger, ctx: Context): number {
  const rows = ledger.db.prepare("SELECT c.signature, c.wallet FROM classifications c WHERE c.type = 'unknown'").all() as { signature: string; wallet: string }[];
  let changed = 0;
  for (const r of rows) {
    const raw = ledger.raw(r.signature);
    if (!raw) continue;
    const x = extract(raw, r.wallet);
    const c = classify(x, ctx);
    if (c.type === "unknown") continue;
    ledger.saveTx(x, c);
    changed++;
  }
  return changed;
}
