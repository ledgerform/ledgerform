// Manual entries (off-chain purchases, sales, exchange fees, swaps on other chains): checked in full, then added all
// together or not at all. The format is in the README ("Manual entries") and config/manual-entries.example.json.
import type { Ledger, ManualEntry } from "./db.js";

export const MANUAL_KINDS = ["acquisition", "disposal", "sale_gbp", "swap_out", "swap_in", "fee", "other"] as const;
const DECIMAL = /^-?\d+(\.\d+)?$/;

/** The problems with one entry (empty: none). */
function problems(e: Record<string, unknown>): string[] {
  const out: string[] = [];
  const str = (k: string) => typeof e[k] === "string" && (e[k] as string).trim() !== "";
  if (!str("owner")) out.push(`"owner" is missing (use "personal")`);
  else if (e.owner !== "personal") out.push(`"owner" is "${String(e.owner)}": only "personal" is accepted (individuals only)`);
  if (!MANUAL_KINDS.includes(e.kind as never)) out.push(`"kind" must be one of ${MANUAL_KINDS.join(", ")}`);
  const now = Date.now() / 1000;
  if (typeof e.ts !== "number" || !Number.isInteger(e.ts) || e.ts < 1_230_000_000 || e.ts > now + 86_400)
    out.push(`"ts" must be the time as a whole number of Unix seconds (e.g. 1790000000), not a date string or milliseconds`);
  if (!str("asset")) out.push(`"asset" is missing (e.g. "SOL")`);
  if (typeof e.amount !== "string") out.push(`"amount" must be a string of digits (e.g. "2" or "-1.5"), not a number`);
  else if (!DECIMAL.test(e.amount) || Number(e.amount) === 0) out.push(`"amount" must be a non-zero number written as a string`);
  else {
    const n = Number(e.amount);
    if ((e.kind === "acquisition" || e.kind === "swap_in") && n < 0) out.push(`"amount" must be positive for ${String(e.kind)} (coins received)`);
    if ((e.kind === "disposal" || e.kind === "sale_gbp" || e.kind === "swap_out") && n > 0) out.push(`"amount" must be negative for ${String(e.kind)} (coins given)`);
  }
  // a pound value may be left out, or null where it does not apply
  for (const k of ["cost_gbp", "consideration_gbp", "fee_gbp"]) if (e[k] !== undefined && e[k] !== null && (typeof e[k] !== "string" || !DECIMAL.test(e[k] as string) || Number(e[k]) < 0))
    out.push(`"${k}" must be pounds written as a string (e.g. "150.00")`);
  if ((e.kind === "acquisition" || e.kind === "swap_in") && (e.cost_gbp === undefined || e.cost_gbp === null)) out.push(`"cost_gbp" is needed for ${String(e.kind)} (what the coins cost, in pounds)`);
  if ((e.kind === "disposal" || e.kind === "sale_gbp" || e.kind === "swap_out") && (e.consideration_gbp === undefined || e.consideration_gbp === null))
    out.push(`"consideration_gbp" is needed for ${String(e.kind)} (what was received, in pounds)`);
  if ((e.kind === "swap_out" || e.kind === "swap_in") && !str("reference")) out.push(`"reference" is needed for ${String(e.kind)} (the same text on both legs of the swap)`);
  if (!str("location")) out.push(`"location" is missing (where the coins were, e.g. "Example Exchange")`);
  if (e.linked_deposits !== undefined && (!Array.isArray(e.linked_deposits) || e.linked_deposits.some((s) => typeof s !== "string")))
    out.push(`"linked_deposits" must be a list of transaction signatures`);
  return out;
}

/** Checks every entry, then adds them all in one database transaction; any problem adds nothing and throws a message
 *  naming each entry and field. Returns the ids added. */
export function addManualEntries(ledger: Ledger, input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("The manual entries file must be a list: [ { ... }, { ... } ]. Nothing was added.");
  // an object whose keys all start with "_" is a comment (e.g. the example file's first line): skipped
  const entries: unknown[] = input.filter((e: unknown) => !(e && typeof e === "object" && !Array.isArray(e) && Object.keys(e as object).length > 0 && Object.keys(e as object).every((k) => k.startsWith("_"))));
  const msgs: string[] = [];
  const seen = new Set<string>();
  entries.forEach((e, i) => {
    if (!e || typeof e !== "object") { msgs.push(`entry ${i + 1}: not an object`); return; }
    const o = e as Record<string, unknown>;
    const name = typeof o.id === "string" && o.id.trim() ? o.id : `entry ${i + 1}`;
    if (name === `entry ${i + 1}`) msgs.push(`${name}: "id" is missing (any unique text, e.g. "buy-1")`);
    else if (seen.has(name)) msgs.push(`${name}: this id appears twice in the file`);
    seen.add(name);
    for (const p of problems(o)) msgs.push(`${name}: ${p}`);
  });
  // a linked deposit must already be in the ledger (the sync has to have run and found it)
  const synced = (ledger.db.prepare("SELECT COUNT(*) n FROM transactions").get() as { n: number }).n > 0;
  const isDeposit = ledger.db.prepare("SELECT 1 FROM classifications WHERE signature = ? AND type = 'deposit_from_exchange'");
  for (const e of entries as Record<string, unknown>[]) for (const s of (Array.isArray(e?.linked_deposits) ? e.linked_deposits : []) as string[])
    if (typeof s === "string" && !isDeposit.get(s))
      msgs.push(`${String(e.id)}: linked deposit ${s.slice(0, 12)}… is not in the ledger as an exchange deposit${synced ? "" : " (the ledger has not synced yet)"}: run \`npm run ledger\` first, then add the entries again`);
  if (msgs.length) throw new Error(`Manual entries not added:\n${msgs.map((m) => `  - ${m}`).join("\n")}\nNothing was added.`);
  ledger.db.exec("BEGIN");
  try {
    for (const e of entries as ManualEntry[]) ledger.upsertManual(e);
    ledger.db.exec("COMMIT");
  } catch (err) {
    ledger.db.exec("ROLLBACK");
    throw new Error(`Manual entries not added: ${(err as Error).message}. Nothing was added.`);
  }
  return (entries as ManualEntry[]).map((e) => e.id);
}
