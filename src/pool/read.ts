// Read ledger.db into pooling inputs (read-only).
import type { DatabaseSync } from "node:sqlite";
import { INDIVIDUALS_NOTICE } from "../notice.js";
import type { Token } from "./cgt.js";
import type { ManualRow, PriceAt, TxRow } from "./events.js";

export function readTxs(db: DatabaseSync): TxRow[] {
  // wallets.parent (escrow sub-accounts) is added by the ledger run; a database not yet migrated simply has no escrows
  const hasParent = (db.prepare("PRAGMA table_info(wallets)").all() as { name: string }[]).some((c) => c.name === "parent");
  const parentCol = hasParent ? "w.parent" : "NULL";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = db.prepare(`SELECT t.signature, t.wallet, COALESCE(p.label, w.label) AS label, w.owner, ${parentCol} AS parent, c.type, t.block_time, t.fee_lamports, t.fee_payer
    FROM transactions t JOIN wallets w ON w.address = t.wallet LEFT JOIN wallets p ON p.address = ${parentCol}
    JOIN classifications c ON c.signature = t.signature AND c.wallet = t.wallet
    ORDER BY t.block_time, t.signature`).all() as any[];
  const legs = db.prepare("SELECT symbol, delta_raw, gbp_value FROM movements WHERE signature = ? AND wallet = ?");
  return rows.map((r) => {
    if (r.owner !== "personal") throw new Error(`wallet ${r.label} is marked ${r.owner}: refused. ${INDIVIDUALS_NOTICE}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ls = (legs.all(r.signature, r.wallet) as any[]).map((l) => ({ symbol: l.symbol as string, deltaRaw: BigInt(l.delta_raw), gbp: l.gbp_value === null ? null : Number(l.gbp_value) }));
    return { signature: r.signature, wallet: r.wallet, label: r.label, type: r.type, blockTime: Number(r.block_time),
      feeLamports: Number(r.fee_lamports), walletPaidFee: r.fee_payer === r.wallet, legs: ls, escrowOf: r.parent ?? undefined };
  });
}

export function readManual(db: DatabaseSync): ManualRow[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (db.prepare("SELECT id, owner, kind, ts, asset, amount, cost_gbp, consideration_gbp, location, reference FROM manual_entries ORDER BY ts").all() as any[]).map((m) => {
    if (m.owner !== "personal") throw new Error(`manual entry ${m.id} is marked ${m.owner}: refused. ${INDIVIDUALS_NOTICE}`);
    return { id: m.id, kind: m.kind, ts: Number(m.ts), asset: m.asset, amount: m.amount, costGbp: m.cost_gbp === null ? null : Number(m.cost_gbp), location: m.location,
      considerationGbp: m.consideration_gbp === null ? null : Number(m.consideration_gbp), reference: m.reference ?? null };
  });
}

/** Nearest stored 1-minute Coinbase price within 10 minutes. */
export function priceLookup(db: DatabaseSync): PriceAt {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ps = db.prepare("SELECT ts, sol_gbp, usdc_gbp FROM prices ORDER BY ts").all() as any[];
  return (token: Token, ts: number) => {
    let best: { ts: number; v: number } | null = null;
    for (const p of ps) {
      const v = token === "SOL" ? p.sol_gbp : p.usdc_gbp;
      if (v == null) continue;
      if (!best || Math.abs(p.ts - ts) < Math.abs(best.ts - ts)) best = { ts: p.ts, v };
    }
    if (!best || Math.abs(best.ts - ts) > 600) return null;
    return { gbp: Number(best.v), source: `coinbase ${token}-GBP 1m @${new Date(best.ts * 1000).toISOString().slice(0, 16)}Z` };
  };
}
