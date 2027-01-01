// The coins we pool, by their exact Solana mint, and Jupiter Perps' custody accounts. Pure.
// BTC, ETH and USDT are the coins Jupiter Perps uses. Their mints and
// decimals were read from Jupiter's pool account 5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq and its custody accounts
// on chain (custody layout: discriminator, pool, mint, token account, decimals): USDT's mint is taken from
// its custody account, not from memory. Any other version of a coin (cbBTC, a bridged ETH, Jupiter's own dollar coin in
// the pool's sixth custody) is a different mint and is not pooled: it stays held.
import type { Token } from "./cgt.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const BTC_MINT = "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh";
export const ETH_MINT = "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs";
export const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

/** mint -> pooled coin (native SOL's pseudo-mint "SOL" included) */
export const COIN_OF_MINT: Record<string, Token> = { SOL: "SOL", [SOL_MINT]: "SOL", [USDC_MINT]: "USDC", [BTC_MINT]: "BTC", [ETH_MINT]: "ETH", [USDT_MINT]: "USDT" };
/** decimals on chain (custody accounts agree: BTC 8, ETH 8, USDT 6) */
export const MINT_DECIMALS: Record<string, number> = { SOL: 9, [SOL_MINT]: 9, [USDC_MINT]: 6, [BTC_MINT]: 8, [ETH_MINT]: 8, [USDT_MINT]: 6 };
export const coinOfMint = (mint: string): Token | null => COIN_OF_MINT[mint] ?? null;

/** Coins priced from Coinbase one-minute GBP candles only (no fallback), and checked against each trade's own rate. */
export const NEW_COINS = ["BTC", "ETH", "USDT"] as const;
export type NewCoin = (typeof NEW_COINS)[number];
export const isNewCoin = (t: string): t is NewCoin => (NEW_COINS as readonly string[]).includes(t);

/** Jupiter Perps custody accounts (pool accounts, read on chain) -> the coin each holds. */
export const JUPITER_CUSTODIES: Record<string, Token> = {
  "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz": "SOL",
  AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn: "ETH",
  "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm": "BTC",
  G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa: "USDC",
  "4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk": "USDT",
  // DdwY1ELc9rRK7xNL3hTXabSFBmVrTPpfsUZSv2Y3LL1U holds JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD: not pooled
};

/** A trade's own rate and the Coinbase price may be at most this far apart (1%), or the event is held. */
export const RATE_TOLERANCE = 0.01;
