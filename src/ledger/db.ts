// SQLite store (Node's built-in node:sqlite). Every write is an upsert keyed on the signature,
// so re-runs never duplicate. Amounts are stored as exact integer strings in base units (lamports etc.).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MINTS, NATIVE_SOL } from "./config.js";
import type { Classification } from "./classify.js";
import type { Extracted } from "./extract.js";
import type { PriceRow } from "./prices.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wallets (
  address TEXT PRIMARY KEY, label TEXT NOT NULL, owner TEXT NOT NULL CHECK (owner = 'personal' OR owner LIKE 'business:%'), added_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS raw_tx (signature TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at TEXT NOT NULL);
-- One row per (signature, wallet): a transfer between two own wallets appears once for each side.
CREATE TABLE IF NOT EXISTS transactions (
  signature TEXT NOT NULL, wallet TEXT NOT NULL, slot INTEGER NOT NULL, block_time INTEGER NOT NULL,
  fee_lamports TEXT NOT NULL, fee_payer TEXT NOT NULL, status TEXT NOT NULL, version TEXT NOT NULL,
  programs TEXT NOT NULL, instructions TEXT NOT NULL, PRIMARY KEY (signature, wallet));
CREATE TABLE IF NOT EXISTS movements (
  signature TEXT NOT NULL, wallet TEXT NOT NULL, mint TEXT NOT NULL, symbol TEXT NOT NULL, decimals INTEGER,
  pre_raw TEXT NOT NULL, post_raw TEXT NOT NULL, delta_raw TEXT NOT NULL, amount_delta TEXT NOT NULL,
  gbp_value REAL, price_ts INTEGER, PRIMARY KEY (signature, wallet, mint));
CREATE TABLE IF NOT EXISTS classifications (
  signature TEXT NOT NULL, wallet TEXT NOT NULL, type TEXT NOT NULL, counterparty TEXT, counterparty_label TEXT,
  rule TEXT NOT NULL, programs TEXT NOT NULL, notes TEXT NOT NULL, linked_lot TEXT, classified_at TEXT NOT NULL,
  PRIMARY KEY (signature, wallet));
CREATE TABLE IF NOT EXISTS prices (
  ts INTEGER PRIMARY KEY, sol_usd REAL, sol_gbp REAL, usdc_gbp REAL, gbp_usd REAL, source TEXT NOT NULL);
-- Off-chain or manual lots (e.g. purchases on an exchange). Part of the owner's UK pool.
CREATE TABLE IF NOT EXISTS manual_entries (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL CHECK (owner = 'personal' OR owner LIKE 'business:%'),
  kind TEXT NOT NULL, ts INTEGER NOT NULL, asset TEXT NOT NULL, amount TEXT NOT NULL,
  consideration_gbp TEXT, fee_gbp TEXT, cost_gbp TEXT, location TEXT NOT NULL, reference TEXT, notes TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dca_orders (order_account TEXT PRIMARY KEY, wallet TEXT NOT NULL, input_mint TEXT NOT NULL, created_signature TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT, new_txs INTEGER, summary TEXT);
`;

export function units(raw: bigint, decimals: number | undefined): string {
  if (decimals === undefined) return raw.toString();
  const neg = raw < 0n;
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, "0");
  const out = decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
  return (neg ? "-" : "") + out;
}

export class Ledger {
  db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // escrow sub-accounts (e.g. a DCA order's escrow) carry the address of the wallet they belong to
    try { this.db.exec("ALTER TABLE wallets ADD COLUMN parent TEXT"); } catch { /* column exists */ }
    // sponsored swaps: the loan / swap / repayment rows carry their link (JSON, see ledger/sponsor.ts)
    try { this.db.exec("ALTER TABLE classifications ADD COLUMN link TEXT"); } catch { /* column exists */ }
    // BTC, ETH and USDT GBP prices (Coinbase one-minute candles)
    for (const c of ["btc_gbp", "eth_gbp", "usdt_gbp"]) try { this.db.exec(`ALTER TABLE prices ADD COLUMN ${c} REAL`); } catch { /* column exists */ }
  }

  upsertWallet(address: string, label: string, owner: string, parent: string | null = null) {
    this.db.prepare(`INSERT INTO wallets (address, label, owner, added_at, parent) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(address) DO UPDATE SET label = excluded.label, owner = excluded.owner, parent = excluded.parent`).run(address, label, owner, new Date().toISOString(), parent);
  }

  hasTx(signature: string, wallet: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM transactions WHERE signature = ? AND wallet = ?").get(signature, wallet);
  }

  saveRaw(signature: string, tx: unknown) {
    this.db.prepare("INSERT INTO raw_tx (signature, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(signature) DO NOTHING")
      .run(signature, JSON.stringify(tx), new Date().toISOString());
  }

  raw(signature: string): unknown | null {
    const r = this.db.prepare("SELECT json FROM raw_tx WHERE signature = ?").get(signature) as { json: string } | undefined;
    return r ? JSON.parse(r.json) : null;
  }

  saveTx(x: Extracted, c: Classification) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`INSERT INTO transactions (signature, wallet, slot, block_time, fee_lamports, fee_payer, status, version, programs, instructions)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(signature, wallet) DO UPDATE SET
        slot = excluded.slot, block_time = excluded.block_time, fee_lamports = excluded.fee_lamports, fee_payer = excluded.fee_payer,
        status = excluded.status, version = excluded.version, programs = excluded.programs, instructions = excluded.instructions`)
        .run(x.signature, x.wallet, x.slot, x.blockTime, x.feeLamports.toString(), x.feePayer, x.status, x.version, x.programs.join(" "), x.instructionNames.join(","));
      this.db.prepare("DELETE FROM movements WHERE signature = ? AND wallet = ?").run(x.signature, x.wallet);
      for (const m of x.movements) {
        const meta = MINTS[m.mint];
        this.db.prepare(`INSERT INTO movements (signature, wallet, mint, symbol, decimals, pre_raw, post_raw, delta_raw, amount_delta)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(x.signature, x.wallet, m.mint, meta?.symbol ?? m.mint.slice(0, 6), meta?.decimals ?? null,
            m.pre.toString(), m.post.toString(), m.delta.toString(), units(m.delta, meta?.decimals));
      }
      this.saveClassification(x.signature, x.wallet, c);
      if (c.learnedOrder) {
        this.db.prepare("INSERT INTO dca_orders (order_account, wallet, input_mint, created_signature) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
          .run(c.learnedOrder.account, x.wallet, c.learnedOrder.inputMint, x.signature);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  saveClassification(signature: string, wallet: string, c: Classification) {
    this.db.prepare(`INSERT INTO classifications (signature, wallet, type, counterparty, counterparty_label, rule, programs, notes, classified_at, link)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(signature, wallet) DO UPDATE SET type = excluded.type, counterparty = excluded.counterparty,
      counterparty_label = excluded.counterparty_label, rule = excluded.rule, programs = excluded.programs, notes = excluded.notes,
      classified_at = excluded.classified_at, link = excluded.link`)
      .run(signature, wallet, c.type, c.counterparty, c.counterpartyLabel, c.rule, c.programs.join(" "), c.notes, new Date().toISOString(),
        c.link ? JSON.stringify(c.link) : null);
  }

  /** Escrow sub-accounts already registered (wallets.parent set): address, label, parent, and the input mint they were funded with. */
  escrowWallets(): { address: string; label: string; parent: string; inputMint: string | null }[] {
    const rows = this.db.prepare("SELECT address, label, parent FROM wallets WHERE parent IS NOT NULL ORDER BY added_at, address").all() as { address: string; label: string; parent: string }[];
    return rows.map((r) => {
      const m = this.db.prepare(`SELECT m.mint FROM movements m JOIN transactions t USING (signature, wallet)
        WHERE m.wallet = ? AND m.mint <> 'SOL' AND CAST(m.delta_raw AS INTEGER) > 0 ORDER BY t.slot LIMIT 1`).get(r.address) as { mint: string } | undefined;
      return { ...r, inputMint: m?.mint ?? null };
    });
  }

  dcaOrders(): Map<string, { wallet: string; inputMint: string }> {
    const rows = this.db.prepare("SELECT order_account, wallet, input_mint FROM dca_orders").all() as { order_account: string; wallet: string; input_mint: string }[];
    return new Map(rows.map((r) => [r.order_account, { wallet: r.wallet, inputMint: r.input_mint }]));
  }

  priceAt(ts: number): PriceRow | null {
    const r = this.db.prepare("SELECT * FROM prices WHERE ts = ?").get(ts - (ts % 60)) as
      { ts: number; sol_usd: number | null; sol_gbp: number | null; usdc_gbp: number | null; gbp_usd: number | null; source: string;
        btc_gbp?: number | null; eth_gbp?: number | null; usdt_gbp?: number | null } | undefined;
    return r ? { ts: r.ts, solUsd: r.sol_usd, solGbp: r.sol_gbp, usdcGbp: r.usdc_gbp, gbpUsd: r.gbp_usd, source: r.source,
      btcGbp: r.btc_gbp ?? null, ethGbp: r.eth_gbp ?? null, usdtGbp: r.usdt_gbp ?? null } : null;
  }

  savePrice(p: PriceRow) {
    this.db.prepare(`INSERT INTO prices (ts, sol_usd, sol_gbp, usdc_gbp, gbp_usd, source, btc_gbp, eth_gbp, usdt_gbp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ts) DO UPDATE SET sol_usd = excluded.sol_usd, sol_gbp = excluded.sol_gbp, usdc_gbp = excluded.usdc_gbp,
      gbp_usd = excluded.gbp_usd, source = excluded.source, btc_gbp = excluded.btc_gbp, eth_gbp = excluded.eth_gbp, usdt_gbp = excluded.usdt_gbp`)
      .run(p.ts, p.solUsd, p.solGbp, p.usdcGbp, p.gbpUsd, p.source, p.btcGbp ?? null, p.ethGbp ?? null, p.usdtGbp ?? null);
  }

  /** Movements without a GBP value yet, for valuation. */
  unvalued(): { signature: string; wallet: string; mint: string; delta_raw: string; decimals: number | null; block_time: number }[] {
    return this.db.prepare(`SELECT m.signature, m.wallet, m.mint, m.delta_raw, m.decimals, t.block_time FROM movements m
      JOIN transactions t USING (signature, wallet) WHERE m.gbp_value IS NULL`).all() as never;
  }

  setValue(signature: string, wallet: string, mint: string, gbp: number | null, priceTs: number) {
    this.db.prepare("UPDATE movements SET gbp_value = ?, price_ts = ? WHERE signature = ? AND wallet = ? AND mint = ?").run(gbp, priceTs, signature, wallet, mint);
  }

  /** Ledger balance per wallet per mint (sum of exact deltas), optionally only up to a slot. */
  balances(wallet: string, maxSlot = Number.MAX_SAFE_INTEGER): Map<string, bigint> {
    const rows = this.db.prepare(`SELECT m.mint, m.delta_raw FROM movements m JOIN transactions t USING (signature, wallet)
      WHERE m.wallet = ? AND t.slot <= ?`).all(wallet, maxSlot) as { mint: string; delta_raw: string }[];
    const out = new Map<string, bigint>();
    for (const r of rows) out.set(r.mint, (out.get(r.mint) ?? 0n) + BigInt(r.delta_raw));
    return out;
  }

  /** Native SOL balance before the wallet's first recorded transaction (0 for a wallet whose whole history is stored).
   *  Several SOL movements can share the first slot, and their stored order says nothing about the order they ran in:
   *  the opening balance is where the one chain they form starts (each movement starts where another ended).
   *  Throws if they do not form one chain (a gap, a fork, or more than one possible opening balance). */
  openingLamports(wallet: string): bigint {
    const rows = this.db.prepare(`SELECT m.signature, m.pre_raw, m.post_raw FROM movements m JOIN transactions t USING (signature, wallet)
      WHERE m.wallet = ? AND m.mint = ? AND t.slot = (SELECT MIN(t2.slot) FROM movements m2 JOIN transactions t2 USING (signature, wallet)
        WHERE m2.wallet = ? AND m2.mint = ?)`).all(wallet, NATIVE_SOL, wallet, NATIVE_SOL) as { signature: string; pre_raw: string; post_raw: string }[];
    if (rows.length <= 1) return rows[0] ? BigInt(rows[0].pre_raw) : 0n;
    if (rows.length > 12) throw new Error(`openingLamports: ${rows.length} SOL movements in the first slot, too many to chain`);
    const ms = rows.map((r) => ({ pre: BigInt(r.pre_raw), post: BigInt(r.post_raw) }));
    // every order in which ALL the movements chain end to end; collect the distinct opening balances
    const openings = new Set<bigint>();
    const used = ms.map(() => false);
    const walk = (at: bigint, left: number, start: bigint) => {
      if (left === 0) { openings.add(start); return; }
      ms.forEach((m, i) => { if (!used[i] && m.pre === at) { used[i] = true; walk(m.post, left - 1, start); used[i] = false; } });
    };
    ms.forEach((m, i) => { used[i] = true; walk(m.post, ms.length - 1, m.pre); used[i] = false; });
    if (openings.size !== 1) {
      const list = rows.map((r) => `${r.signature.slice(0, 8)} ${r.pre_raw}->${r.post_raw}`).join(", ");
      throw new Error(`openingLamports: first-slot SOL movements do not form one chain (${openings.size ? "more than one possible opening" : "no chain"}): ${list}`);
    }
    return [...openings][0]!;
  }

  upsertManual(e: ManualEntry) {
    this.db.prepare(`INSERT INTO manual_entries (id, owner, kind, ts, asset, amount, consideration_gbp, fee_gbp, cost_gbp, location, reference, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, kind = excluded.kind, ts = excluded.ts,
      asset = excluded.asset, amount = excluded.amount, consideration_gbp = excluded.consideration_gbp, fee_gbp = excluded.fee_gbp,
      cost_gbp = excluded.cost_gbp, location = excluded.location, reference = excluded.reference, notes = excluded.notes`)
      .run(e.id, e.owner, e.kind, e.ts, e.asset, e.amount, e.consideration_gbp ?? null, e.fee_gbp ?? null, e.cost_gbp ?? null,
        e.location, e.reference ?? null, e.notes ?? null, new Date().toISOString());
    for (const sig of e.linked_deposits ?? []) this.linkDeposit(sig, e.id);
  }

  /** Link an on-chain exchange deposit to the purchase lot it came from (cost carries over; not a disposal). */
  linkDeposit(signature: string, lotId: string): number {
    const r = this.db.prepare("UPDATE classifications SET linked_lot = ? WHERE signature = ? AND type = 'deposit_from_exchange'").run(lotId, signature);
    if (Number(r.changes) === 0) throw new Error(`no deposit_from_exchange row for ${signature.slice(0, 12)}… (sync first?)`);
    return Number(r.changes);
  }
}

export interface ManualEntry {
  /** "sale_gbp": a disposal for pounds (its proceeds go to personal funds in the journal); otherwise as "disposal" */
  id: string; owner: string; kind: "acquisition" | "disposal" | "sale_gbp" | "other"; ts: number; asset: string; amount: string;
  consideration_gbp?: string; fee_gbp?: string; cost_gbp?: string; location: string; reference?: string; notes?: string;
  linked_deposits?: string[]; // signatures of on-chain deposits that came from this lot
}
