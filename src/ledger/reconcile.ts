// Reconciliation rows (on-chain vs ledger) and the one-line result the nightly run posts. Pure apart from reading the db.
import { NATIVE_SOL } from "./config.js";
import type { Ledger } from "./db.js";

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
