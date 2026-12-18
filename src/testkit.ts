// Test helpers: obviously fake addresses and a builder for Solana getTransaction (jsonParsed) results.
// Nothing here refers to a real wallet, transaction or amount.
import { PROGRAMS, USDC_MINT } from "./ledger/config.js";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A valid-looking but made-up base58 address, e.g. fakeAddress("Spot") -> "Spot1111…" (43 chars). */
export function fakeAddress(tag: string): string {
  const clean = [...tag].filter((c) => B58.includes(c)).join("");
  return (clean + "1".repeat(43)).slice(0, 43);
}
export function fakeSignature(tag: string): string {
  const clean = [...tag].filter((c) => B58.includes(c)).join("");
  return (clean + "Sig" + "1".repeat(88)).slice(0, 88);
}

export const SPOT = fakeAddress("FakeSpotWa11et");
export const PERPS = fakeAddress("FakePerpsWa11et");
export const DCA = fakeAddress("FakeDcaWa11et");
export const EXCHANGE = fakeAddress("FakeExchangeHotWa11et");
export const STRANGER = fakeAddress("FakeStranger");
export const RECURRING_SIGNER = fakeAddress("FakeRecurringSigner");

export interface TokenBal { index: number; owner: string; mint: string; pre: bigint; post: bigint }
export interface FakeTxOpts {
  sig: string; blockTime?: number; feePayer: string; signers?: string[]; others?: string[];
  solPre?: Record<string, bigint>; solPost?: Record<string, bigint>; tokens?: TokenBal[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  instructions?: any[]; logs?: string[]; fee?: number; err?: unknown;
}

/** Build a getTransaction-shaped object. Account 0 is the fee payer. */
export function fakeTx(o: FakeTxOpts) {
  const keys = [o.feePayer, ...(o.others ?? []).filter((k) => k !== o.feePayer)];
  const signers = new Set([o.feePayer, ...(o.signers ?? [])]);
  const bal = (m: Record<string, bigint> | undefined, k: string) => Number(m?.[k] ?? 1_000_000_000n);
  const tb = (field: "pre" | "post") => (o.tokens ?? []).map((t) => ({ accountIndex: t.index, owner: t.owner, mint: t.mint,
    uiTokenAmount: { amount: String(t[field]), decimals: t.mint === USDC_MINT ? 6 : 9 } }));
  return {
    slot: 1, blockTime: o.blockTime ?? 1_800_000_000, version: 0,
    transaction: { signatures: [o.sig], message: { accountKeys: keys.map((k) => ({ pubkey: k, signer: signers.has(k) })), instructions: o.instructions ?? [] } },
    meta: { err: o.err ?? null, fee: o.fee ?? 5000, preBalances: keys.map((k) => bal(o.solPre, k)), postBalances: keys.map((k) => bal(o.solPost, k)),
      preTokenBalances: tb("pre"), postTokenBalances: tb("post"), logMessages: o.logs ?? [], innerInstructions: [] },
  };
}

export const solTransfer = (from: string, to: string, lamports: bigint) =>
  ({ programId: PROGRAMS.system, parsed: { type: "transfer", info: { source: from, destination: to, lamports: Number(lamports) } } });
export const tokenTransfer = (fromAcc: string, toAcc: string, mint: string, amount: bigint, authority: string) =>
  ({ programId: PROGRAMS.token, parsed: { type: "transferChecked", info: { source: fromAcc, destination: toAcc, mint, authority, tokenAmount: { amount: String(amount) } } } });
