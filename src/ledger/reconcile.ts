// Reconciliation rows (on-chain vs ledger) and the one-line result the nightly run posts. Pure apart from reading the db.
import type { DatabaseSync } from "node:sqlite";
import { NATIVE_SOL } from "./config.js";
import type { Ledger } from "./db.js";

/** The latest ledger run's balance check against the chain, for the Xero commit gate: passed only when the latest run
 *  finished and its summary says "Reconciliation PASS (n/n)". A FAIL, a run that did not finish, or no run at all refuses
 *  a --commit. Read-only. */
export interface ChainCheck { pass: boolean; reason: string }
export function chainCheck(db: DatabaseSync): ChainCheck {
  const r = db.prepare("SELECT started_at, finished_at, summary FROM runs ORDER BY id DESC LIMIT 1").get() as
    { started_at: string; finished_at: string | null; summary: string | null } | undefined;
  if (!r) return { pass: false, reason: "no ledger run with a balance check against the chain" };
  if (!r.finished_at) return { pass: false, reason: `the latest ledger run did not finish (started ${r.started_at}): no balance check against the chain` };
  const m = /Reconciliation (PASS|FAIL) \((\d+)\/(\d+)\)\.?[^\n]*/.exec(r.summary ?? "");
  if (!m) return { pass: false, reason: `the latest ledger run (started ${r.started_at}) has no balance check against the chain` };
  if (m[1] === "PASS" && m[2] === m[3]) return { pass: true, reason: m[0] };
  return { pass: false, reason: `balance check against the chain failed in the latest ledger run (started ${r.started_at}): ${m[0]}` };
}

export interface RecRow { wallet: string; mint: string; chain: bigint; ledger: bigint | null; pass: boolean; error?: string }

/** The native SOL check for one wallet. If the opening balance cannot be worked out (openingLamports throws), the row
 *  is a FAIL carrying the reason, so the run goes on to write and post its summary instead of stopping silently. */
export function solRow(ledger: Ledger, address: string, label: string, chain: bigint, ledgerBalances: Map<string, bigint>): RecRow {
  try {
    const sol = (ledgerBalances.get(NATIVE_SOL) ?? 0n) + ledger.openingLamports(address);
    return { wallet: label, mint: NATIVE_SOL, chain, ledger: sol, pass: sol === chain };
  } catch (e) {
    return { wallet: label, mint: NATIVE_SOL, chain, ledger: null, pass: false, error: `opening balance error: ${(e as Error).message}` };
  }
}

/** "Reconciliation PASS (n/m)." or "Reconciliation FAIL (n/m). Mismatch: <wallet> <asset> [(reason)], ..." */
export function recLine(rec: RecRow[], sym: (mint: string) => string): string {
  const ok = rec.filter((r) => r.pass).length;
  if (ok === rec.length) return `Reconciliation PASS (${ok}/${rec.length}).`;
  const bad = rec.filter((r) => !r.pass).map((r) => `${r.wallet} ${sym(r.mint)}${r.error ? ` (${r.error.slice(0, 300)})` : ""}`);
  return `Reconciliation FAIL (${ok}/${rec.length}). Mismatch: ${bad.join(", ")}`;
}
