// Pure: a jsonParsed transaction + one wallet -> what happened to that wallet.
import { NATIVE_SOL, PROGRAMS } from "./config.js";

export interface Movement { mint: string; pre: bigint; post: bigint; delta: bigint }
export interface Transfer { kind: "sol" | "token"; mint: string; from: string; to: string; amount: bigint;
  /** a token transfer: the token accounts themselves (from/to are their owners where known) */ fromAccount?: string; toAccount?: string }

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
  /** rent the wallet itself paid for its own token accounts created here (still its money: ownRentPaid) */
  ownRentPaid?: bigint;
  /** every account in the transaction, before and after: native SOL of each key (mint "SOL", owner = the key itself) and
   *  each token account (its owner and mint; a token account absent before or after counts as 0 then), with its lamports */
  balances?: AccountBalance[];
}
export interface AccountBalance { account: string; owner: string; mint: string; pre: bigint; post: bigint; preLamports: bigint; postLamports: bigint }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

/** Token accounts of the wallet CREATED in a successful transaction whose rent the wallet ITSELF paid (the account-create
 *  instruction names the wallet as the payer), with that rent in lamports (a wrapped SOL account's wrapped SOL left out).
 *  That rent is still the wallet's own money, moved into its own account: not spent and not sold. An account someone
 *  else paid for (a relayer, a maker) is not in the list: the wallet's own SOL did not pay for it. Pure. */
export function ownRentPaid(tx: Tx, wallet: string): [string, number][] {
  const meta = tx?.meta, msg = tx?.transaction?.message;
  if (!meta || meta.err || !msg) return [];
  const keys: string[] = [...msg.accountKeys.map((k: { pubkey: string } | string) => (typeof k === "string" ? k : k.pubkey)),
    ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const own = new Set<number>(), wrapped = new Map<number, number>();
  for (const b of (meta.postTokenBalances ?? []) as { accountIndex: number; owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }[]) {
    if (b.owner !== wallet) continue;
    own.add(b.accountIndex);
    if (b.mint === "So11111111111111111111111111111111111111112") wrapped.set(b.accountIndex, Number(b.uiTokenAmount?.amount ?? 0));
  }
  const out: [string, number][] = [];
  for (const ix of [...msg.instructions, ...(meta.innerInstructions ?? []).flatMap((g: { instructions: unknown[] }) => g.instructions)]) {
    const p = ix?.parsed;
    if (!p || typeof p !== "object") continue;
    let acct: string | undefined, payer: string | undefined;
    if ((p.type === "create" || p.type === "createIdempotent") && p.info?.wallet === wallet) { acct = p.info.account; payer = p.info.source; }
    else if (ix.programId === PROGRAMS.system && p.type === "createAccount") { acct = p.info?.newAccount; payer = p.info?.source; }
    if (!acct || payer !== wallet || out.some(([a]) => a === acct)) continue;
    const i = keys.indexOf(acct);
    // an own token account that did not exist before (createIdempotent on an existing account pays nothing)
    if (i < 0 || !own.has(i) || Number(meta.preBalances?.[i] ?? 0) !== 0) continue;
    const rent = Number(meta.postBalances?.[i] ?? 0) - (wrapped.get(i) ?? 0);
    if (rent > 0) out.push([acct, rent]);
  }
  return out;
}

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
  const lamports = (i: number, f: "preBalances" | "postBalances") => BigInt(meta[f]?.[i] ?? 0);
  const balances: AccountBalance[] = keys.map((k, i) => ({ account: k, owner: k, mint: NATIVE_SOL, pre: lamports(i, "preBalances"), post: lamports(i, "postBalances"),
    preLamports: lamports(i, "preBalances"), postLamports: lamports(i, "postBalances") }));
  for (const [idx, a] of tokenAcc) if (keys[idx]) balances.push({ account: keys[idx]!, owner: a.owner, mint: a.mint, pre: a.pre, post: a.post,
    preLamports: lamports(idx, "preBalances"), postLamports: lamports(idx, "postBalances") });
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
      transfers.push({ kind: "token", mint, from, to, amount, fromAccount: p.info.source, toAccount: p.info.destination });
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
    ownRentPaid: ownRentPaid(tx, wallet).reduce((s, [, l]) => s + BigInt(l), 0n),
    balances,
  };
}

function mintOfAccount(acc: Map<number, { mint: string }>, keys: string[], pubkey: string): string | undefined {
  const idx = keys.indexOf(pubkey);
  return idx >= 0 ? acc.get(idx)?.mint : undefined;
}
