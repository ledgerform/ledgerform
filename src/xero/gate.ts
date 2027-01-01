// The basic --commit gate (pure): nothing is written to Xero while the pool does not match the holdings, the latest
// ledger run's balance check against the chain did not pass, or there is an ERROR not tied to a held event.
import type { ChainCheck } from "../ledger/reconcile.js";

export function commitRefusal(pool: { check: { token: string; ok: boolean; diff: number }[]; untiedErrors: string[] }, chain: ChainCheck): string | null {
  const why: string[] = [];
  const bad = pool.check.filter((c) => !c.ok);
  if (bad.length) why.push(`the pool does not match the holdings (${bad.map((c) => `${c.token} diff ${c.diff}`).join(", ")})`);
  if (!chain.pass) why.push(`the balance check against the chain did not pass: ${chain.reason}`);
  if (pool.untiedErrors.length) why.push(`${pool.untiedErrors.length} error${pool.untiedErrors.length === 1 ? "" : "s"} not tied to a held event (listed above)`);
  return why.length ? `REFUSED: --commit while ${why.join("; ")}. Nothing was written. Fix these and run the ledger again.` : null;
}
