import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = path.join(ROOT, "data");
/** LEDGER_DB overrides the database path (used for dry runs on a copy). */
export const DB_FILE = process.env.LEDGER_DB || path.join(DATA_DIR, "ledger.db");

export const PROGRAMS = {
  system: "11111111111111111111111111111111",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  ata: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  jupiterAggregator: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  dflowAggregator: "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH",
  jupiterPerps: "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu",
  // Jupiter's order engine (gasless / RFQ swaps): the wallet signs, a relayer pays the fee, a maker fills ("Instruction: Fill")
  jupiterOrderEngine: "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH",
} as const;

/** Bubblegum (compressed NFTs): a "no effect" transaction must use it. */
export const BUBBLEGUM = "BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY";
/** The known spam programs: a transaction is "no effect" only if every program in it, outer and inner,
 *  is one of these and at least one is Bubblegum (compressed-NFT spam minted to the wallet). Anything else stays unknown. */
export const KNOWN_SPAM_PROGRAMS: readonly string[] = [
  BUBBLEGUM,
  "cmtDvXumGCrqC1Age74AVPhSRVXJMd8PJS91L8KbNCK",   // account compression
  "noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV",   // noop (log wrapper)
  "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d",  // Metaplex Core
  "mcmt6YrQEMKw8Mw43FmpRLmf7BqRnFMKmAcbxE3xkAW",   // Metaplex account compression
  "mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3",   // Metaplex noop
  "ComputeBudget111111111111111111111111111111",
  "11111111111111111111111111111111",              // System
];

export const NATIVE_SOL = "SOL"; // pseudo-mint for native lamports
export const MINTS: Record<string, { symbol: string; decimals: number }> = {
  [NATIVE_SOL]: { symbol: "SOL", decimals: 9 },
  So11111111111111111111111111111111111111112: { symbol: "wSOL", decimals: 9 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", decimals: 6 },
  // USDT, BTC and ETH: the mints and decimals Jupiter Perps' custody accounts hold (read on chain; pool/coins.ts)
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", decimals: 6 },
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": { symbol: "BTC", decimals: 8 },
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": { symbol: "ETH", decimals: 8 },
};
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** config/wallets.json: each lower-case key is one of the owner's wallets, labelled with the upper-cased key
 *  (e.g. "spot" -> "SPOT"). "owners" maps lower-case label -> "personal" | "business:<entity>". Keys starting "_" are comments. */
export interface Wallets { [key: string]: unknown }
export interface Counterparties {
  exchanges: Record<string, { label: string; confirmed: boolean }>;
  jupiterRecurringSigners: string[];
  dustMaxLamports: number;
}

export function loadWallets(): Wallets {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "config", "wallets.json"), "utf8")) as Wallets;
}

/** Upper-cased labels of wallets whose perps are stock perps (non-crypto derivatives): config "scopes": {"<key>": "stock-perps"}. */
export function stockPerpsLabels(w: Wallets = loadWallets()): Set<string> {
  const sc = (w as { scopes?: Record<string, string> }).scopes ?? {};
  return new Set(Object.entries(sc).filter(([k, v]) => !k.startsWith("_") && v === "stock-perps").map(([k]) => k.toUpperCase()));
}

export function loadCounterparties(): Counterparties {
  const c = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "counterparties.json"), "utf8")) as Counterparties;
  return { exchanges: c.exchanges ?? {}, jupiterRecurringSigners: c.jupiterRecurringSigners ?? [], dustMaxLamports: c.dustMaxLamports ?? 10_000 };
}

/** A Solana public address: base58 that decodes to exactly 32 bytes (pure). */
export function isSolanaAddress(s: string): boolean {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(A.indexOf(c));
  let bytes = 0;
  while (n > 0n) { n >>= 8n; bytes++; }
  for (const c of s) { if (c !== "1") break; bytes++; }
  return bytes === 32;
}

/** address -> label (upper-cased config key). */
export function ownWallets(w: Wallets): Record<string, string> {
  const out: Record<string, string> = {};
  // every problem is collected, so one message names every bad entry
  const bad: string[] = [];
  for (const [k, v] of Object.entries(w)) {
    if (k === "owners" || k === "scopes" || k.startsWith("_")) continue;
    if (typeof v !== "string" || !isSolanaAddress(v)) {
      bad.push(`"${k}" is not a Solana address${typeof v === "string" && /^Fake/.test(v) ? " (it is the made-up example address)" : ""}`); continue;
    }
    if (!/^[a-z]+$/.test(k)) { bad.push(`wallet key "${k}" must be lower-case letters (it becomes the label)`); continue; }
    if (out[v]) { bad.push(`address for "${k}" is already listed as ${out[v]}`); continue; }
    out[v] = k.toUpperCase();
  }
  if (bad.length) throw new Error(`config/wallets.json: ${bad.join("; ")}.${bad.some((b) => b.includes("not a Solana address"))
    ? " Put your own public wallet address there (the example file's addresses are made up and will not work)." : ""}`);
  if (!Object.keys(out).length) throw new Error("config/wallets.json: no wallets configured");
  return out;
}
