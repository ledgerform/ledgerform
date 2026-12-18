// Public Solana RPC, read-only, rate limited and retrying. No keys, no signing.
import { PROGRAMS } from "./config.js";

const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const MIN_GAP_MS = 400;
let last = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export let rpcCalls = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function rpc<T = any>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    rpcCalls++;
    let status = 0;
    try {
      const res = await fetch(RPC, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
      status = res.status;
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { result?: T; error?: { code: number; message: string } };
      if (j.error) {
        if (j.error.code === -32429 || /rate|too many/i.test(j.error.message)) throw new Error(j.error.message);
        throw Object.assign(new Error(`${method}: ${j.error.message}`), { fatal: true });
      }
      return j.result as T;
    } catch (e) {
      if ((e as { fatal?: boolean }).fatal || attempt >= 7) throw e;
      await sleep(Math.min(30_000, 1000 * 2 ** attempt) + (status === 429 ? 2000 : 0));
    }
  }
}

export interface SigInfo { signature: string; slot: number; blockTime: number | null; err: unknown }

/** Signatures newer than any already stored (stop at the first known one), returned oldest first. */
export async function newSignatures(address: string, known: (sig: string) => boolean): Promise<SigInfo[]> {
  const out: SigInfo[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await rpc<SigInfo[]>("getSignaturesForAddress", [address, { limit: 1000, ...(before ? { before } : {}) }]);
    let hitKnown = false;
    for (const s of page) {
      if (known(s.signature)) { hitKnown = true; break; }
      out.push(s);
    }
    if (hitKnown || page.length < 1000) break;
    before = page[page.length - 1]!.signature;
  }
  return out.reverse();
}

export async function getTransaction(signature: string): Promise<unknown> {
  const tx = await rpc("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "finalized" }]);
  if (!tx) throw new Error(`transaction not found yet: ${signature}`);
  return tx;
}

export async function getBalance(address: string): Promise<{ slot: number; lamports: bigint }> {
  const r = await rpc<{ context: { slot: number }; value: number }>("getBalance", [address, { commitment: "finalized" }]);
  return { slot: r.context.slot, lamports: BigInt(r.value) };
}

/** Raw token balances owned by the address, summed per mint (Token and Token-2022). */
export async function getTokenBalances(address: string): Promise<{ slot: number; byMint: Map<string, bigint> }> {
  const byMint = new Map<string, bigint>();
  let slot = 0;
  for (const programId of [PROGRAMS.token, PROGRAMS.token2022]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await rpc<{ context: { slot: number }; value: any[] }>("getTokenAccountsByOwner", [address, { programId }, { encoding: "jsonParsed", commitment: "finalized" }]);
    slot = Math.max(slot, r.context.slot);
    for (const a of r.value) {
      const info = a.account.data.parsed.info;
      byMint.set(info.mint, (byMint.get(info.mint) ?? 0n) + BigInt(info.tokenAmount.amount));
    }
  }
  return { slot, byMint };
}
