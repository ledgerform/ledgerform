// Read ledger.db into pooling inputs (read-only).
import type { DatabaseSync } from "node:sqlite";
import { INDIVIDUALS_NOTICE } from "../notice.js";
import { quoteFor } from "../ledger/prices.js";
import type { Token } from "./cgt.js";
import type { ManualRow, PriceAt, TxRow } from "./events.js";

export function readTxs(db: DatabaseSync): TxRow[] {
  // wallets.parent (escrow sub-accounts) is added by the ledger run; a database not yet migrated simply has no escrows
  const hasParent = (db.prepare("PRAGMA table_info(wallets)").all() as { name: string }[]).some((c) => c.name === "parent");
  const parentCol = hasParent ? "w.parent" : "NULL";
  const hasLink = (db.prepare("PRAGMA table_info(classifications)").all() as { name: string }[]).some((c) => c.name === "link");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = db.prepare(`SELECT t.signature, t.wallet, COALESCE(p.label, w.label) AS label, w.owner, ${parentCol} AS parent, c.type, ${hasLink ? "c.link" : "NULL"} AS link, t.block_time, t.fee_lamports, t.fee_payer
    FROM transactions t JOIN wallets w ON w.address = t.wallet LEFT JOIN wallets p ON p.address = ${parentCol}
    JOIN classifications c ON c.signature = t.signature AND c.wallet = t.wallet
    ORDER BY t.block_time, t.signature`).all() as any[];
  // each leg's stored GBP value is used only if the candle behind it is within 10 minutes of the transaction
  const legs = db.prepare(`SELECT m.symbol, m.delta_raw, m.gbp_value, p.ts AS p_ts, p.sol_gbp, p.usdc_gbp, p.source AS p_source
    FROM movements m LEFT JOIN prices p ON p.ts = m.price_ts WHERE m.signature = ? AND m.wallet = ?`);
  return rows.map((r) => {
    if (r.owner !== "personal") throw new Error(`wallet ${r.label} is marked ${r.owner}: refused. ${INDIVIDUALS_NOTICE}`);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ls = (legs.all(r.signature, r.wallet) as any[]).map((l) => {
      const tok = l.symbol === "SOL" || l.symbol === "wSOL" ? "SOL" : l.symbol === "USDC" ? "USDC" : null;
      const q = tok && l.p_ts != null ? quoteFor({ ts: l.p_ts, solUsd: null, solGbp: l.sol_gbp, usdcGbp: l.usdc_gbp, gbpUsd: null, source: l.p_source ?? "" }, tok, Number(r.block_time)) : null;
      const ok = l.gbp_value !== null && q !== null;
      return { symbol: l.symbol as string, deltaRaw: BigInt(l.delta_raw), gbp: ok ? Number(l.gbp_value) : null,
        ...(q ? { priceSource: `${q.source} (${q.ageMin} min away)` } : {}) };
    });
    return { signature: r.signature, wallet: r.wallet, label: r.label, type: r.type, blockTime: Number(r.block_time),
      feeLamports: Number(r.fee_lamports), walletPaidFee: r.fee_payer === r.wallet, legs: ls, escrowOf: r.parent ?? undefined,
      ...(r.link ? { link: JSON.parse(r.link) } : {}) };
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

/** The stored price row nearest to `ts` (as before), used only if its candle is within 10 minutes of `ts`; the source
 *  records the candle and how many minutes away it was. */
export function priceLookup(db: DatabaseSync): PriceAt {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ps = db.prepare("SELECT ts, sol_gbp, usdc_gbp, source FROM prices ORDER BY ts").all() as any[];
  return (token: Token, ts: number) => {
    if (token !== "SOL" && token !== "USDC") return null;
    let best: { gbp: number; source: string; ageMin: number; d: number } | null = null;
    for (const p of ps) {
      const d = Math.abs(p.ts - ts);
      if (d > 900 || (best && d >= best.d)) continue;
      const q = quoteFor({ ts: p.ts, solUsd: null, solGbp: p.sol_gbp, usdcGbp: p.usdc_gbp, gbpUsd: null, source: p.source ?? "" }, token, ts);
      if (q) best = { ...q, d };
    }
    return best ? { gbp: best.gbp, source: `${best.source} (${best.ageMin} min away)` } : null;
  };
}
