// Pure: a jsonParsed transaction + one wallet -> what happened to that wallet.
import { NATIVE_SOL, PROGRAMS } from "./config.js";

export interface Movement { mint: string; pre: bigint; post: bigint; delta: bigint }
export interface Transfer { kind: "sol" | "token"; mint: string; from: string; to: string; amount: bigint }

export interface Extracted {
  signature: string;
  wallet: string;
  slot: number;
  blockTime: number;
  version: string;
  status: "ok" | "failed";
  feeLamports: bigint;
  feePayer: string;
  walletSigned: boolean;
  signers: string[];
  programs: string[]; // every program id invoked, top level and inner
  instructionNames: string[]; // "Program log: Instruction: X" names, in order
  movements: Movement[]; // native SOL (mint "SOL") + tokens owned by the wallet, non-zero only
  transfers: Transfer[]; // parsed System and SPL transfers, with token accounts resolved to owners where known
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

export function extract(tx: Tx, wallet: string): Extracted {
  const msg = tx.transaction.message;
  const meta = tx.meta;
  const keys: string[] = [
    ...msg.accountKeys.map((k: { pubkey: string } | string) => (typeof k === "string" ? k : k.pubkey)),
    ...(meta.loadedAddresses?.writable ?? []),
    ...(meta.loadedAddresses?.readonly ?? []),
  ];
  const signers: string[] = msg.accountKeys.filter((k: { signer?: boolean }) => typeof k === "object" && k.signer).map((k: { pubkey: string }) => k.pubkey);

  const movements: Movement[] = [];
  const wi = keys.indexOf(wallet);
  if (wi >= 0) {
    const pre = BigInt(meta.preBalances[wi]);
    const post = BigInt(meta.postBalances[wi]);
    if (pre !== post) movements.push({ mint: NATIVE_SOL, pre, post, delta: post - pre });
  }

  // Token accounts: owner and mint from pre/post token balances, keyed by account index.
  const tokenAcc = new Map<number, { owner: string; mint: string; pre: bigint; post: bigint }>();
  for (const [field, list] of [["pre", meta.preTokenBalances ?? []], ["post", meta.postTokenBalances ?? []]] as const) {
    for (const b of list) {
      const cur = tokenAcc.get(b.accountIndex) ?? { owner: b.owner, mint: b.mint, pre: 0n, post: 0n };
      cur[field] = BigInt(b.uiTokenAmount.amount);
      cur.owner = cur.owner || b.owner;
      tokenAcc.set(b.accountIndex, cur);
    }
  }
  const byMint = new Map<string, { pre: bigint; post: bigint }>();
  const ownerOf = new Map<string, string>(); // token account pubkey -> owner
  for (const [idx, a] of tokenAcc) {
    const pk = keys[idx];
    if (pk) ownerOf.set(pk, a.owner);
    if (a.owner !== wallet) continue;
    const m = byMint.get(a.mint) ?? { pre: 0n, post: 0n };
    m.pre += a.pre; m.post += a.post;
    byMint.set(a.mint, m);
  }
  for (const [mint, m] of byMint) if (m.pre !== m.post) movements.push({ mint, pre: m.pre, post: m.post, delta: m.post - m.pre });

  // Instructions (top level + inner): programs and parsed transfers.
  const all = [...msg.instructions, ...(meta.innerInstructions ?? []).flatMap((g: { instructions: unknown[] }) => g.instructions)];
  const programs = new Set<string>();
  const transfers: Transfer[] = [];
  // Accounts created in this tx (ATA create) also tell us owners of new token accounts.
  for (const ix of all) {
    if (ix.parsed?.type === "create" || ix.parsed?.type === "createIdempotent") {
      if (ix.parsed.info?.account && ix.parsed.info?.wallet) ownerOf.set(ix.parsed.info.account, ix.parsed.info.wallet);
    }
  }
  for (const ix of all) {
    programs.add(ix.programId);
    const p = ix.parsed;
    if (!p || typeof p !== "object") continue;
    if (ix.programId === PROGRAMS.system && p.type === "transfer") {
      transfers.push({ kind: "sol", mint: NATIVE_SOL, from: p.info.source, to: p.info.destination, amount: BigInt(p.info.lamports) });
    } else if ((ix.programId === PROGRAMS.token || ix.programId === PROGRAMS.token2022) && (p.type === "transfer" || p.type === "transferChecked")) {
      const amount = BigInt(p.info.tokenAmount?.amount ?? p.info.amount ?? 0);
      const mint = p.info.mint ?? mintOfAccount(tokenAcc, keys, p.info.source) ?? mintOfAccount(tokenAcc, keys, p.info.destination) ?? "?";
      const from = ownerOf.get(p.info.source) ?? p.info.authority ?? p.info.multisigAuthority ?? p.info.source;
      const to = ownerOf.get(p.info.destination) ?? p.info.destination;
      transfers.push({ kind: "token", mint, from, to, amount });
    }
  }

  const instructionNames = (meta.logMessages ?? [])
    .map((l: string) => /^Program log: Instruction: (\w+)/.exec(l)?.[1])
    .filter((x: string | undefined): x is string => !!x);

  return {
    signature: tx.transaction.signatures[0],
    wallet,
    slot: tx.slot,
    blockTime: tx.blockTime ?? 0,
    version: String(tx.version ?? "legacy"),
    status: meta.err ? "failed" : "ok",
    feeLamports: BigInt(meta.fee),
    feePayer: keys[0] ?? "",
    walletSigned: signers.includes(wallet),
    signers,
    programs: [...programs],
    instructionNames,
    movements,
    transfers,
  };
}

function mintOfAccount(acc: Map<number, { mint: string }>, keys: string[], pubkey: string): string | undefined {
  const idx = keys.indexOf(pubkey);
  return idx >= 0 ? acc.get(idx)?.mint : undefined;
}
