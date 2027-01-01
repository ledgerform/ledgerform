// Pure classification of one transaction from one wallet's point of view.
// Rules are applied in order; the first match wins. Each result records the rule and program ids it used.
import { BUBBLEGUM, KNOWN_SPAM_PROGRAMS, MINTS, NATIVE_SOL, PROGRAMS, WSOL_MINT } from "./config.js";
import type { Extracted } from "./extract.js";

export type TxType =
  | "deposit_from_exchange" | "withdraw_to_exchange" | "internal_transfer" | "swap"
  | "perps_open" | "perps_close" | "perps_collateral" | "perps_tpsl" | "perps_limit_place" | "perps_request_cancel"
  | "dca_deposit" | "dca_fill" | "dca_withdraw" | "escrow_fund" | "escrow_return"
  | "sponsor_loan" | "sponsor_repay"
  | "fee_only" | "dust_spam" | "small_receipt" | "no_effect" | "unknown";

/** A small unrequested SOL receipt is under this (0.001 SOL) and above the dust limit; 0.001 SOL or more stays unknown. */
export const SMALL_RECEIPT_MAX_LAMPORTS = 1_000_000;

export interface Context {
  own: Record<string, string>; // address -> wallet label
  exchanges: Record<string, { label: string; confirmed: boolean }>;
  recurringSigners: string[];
  dustMaxLamports: number;
  dcaOrders: Map<string, { wallet: string; inputMint: string }>; // order account -> owner wallet, input mint
  /** Synced escrow sub-accounts (DCA order escrows): escrow address -> owning wallet and input mint. */
  escrows?: Record<string, { parent: string; inputMint: string }>;
}

export interface Classification {
  type: TxType;
  counterparty: string | null;
  counterpartyLabel: string | null;
  rule: string;
  programs: string[];
  notes: string;
  learnedOrder?: { account: string; inputMint: string };
  /** Set on the three rows of a sponsored swap (loan, swap, repayment); see ledger/sponsor.ts. */
  link?: SponsorLink;
}

/** A sponsored swap: a sponsor lends the wallet SOL, the wallet swaps, then repays the loan (plus a small fee) to the
 *  sponsor, and rent from a closed account may come back to the wallet. Lamport amounts are integer strings. */
export interface SponsorLink {
  role: "loan" | "swap" | "repay";
  sponsor: string; loan: string; swap: string; repay: string;
  loanLamports: string; feeLamports: string; rentLamports: string;
  /** Where the fee went (null: no fee). feeToThirdAddress: not the sponsor, so it is flagged for review. */
  feeRecipient: string | null; feeToThirdAddress: boolean;
}

const short = (a: string) => `${a.slice(0, 6)}…`;

export function classify(x: Extracted, ctx: Context): Classification {
  const w = x.wallet;
  const progs = x.programs.filter((p) => p !== PROGRAMS.computeBudget);
  const res = (type: TxType, rule: string, used: string[], extra: Partial<Classification> = {}): Classification =>
    ({ type, counterparty: null, counterpartyLabel: null, rule, programs: used, notes: "", ...extra });
  const net = (mint: string) => x.movements.find((m) => m.mint === mint)?.delta ?? 0n;
  const tokenMoves = x.movements.filter((m) => m.mint !== NATIVE_SOL);
  const solNet = net(NATIVE_SOL);
  const ins = x.transfers.filter((t) => t.to === w && t.from !== w);
  const outs = x.transfers.filter((t) => t.from === w && t.to !== w);

  // 1. Failed: only the fee moved.
  if (x.status === "failed") return res("fee_only", "status=failed (fee only)", progs, { notes: "failed transaction" });

  // 1b. A synced escrow sub-account (e.g. a DCA order's escrow), seen from the escrow's side.
  const esc = ctx.escrows?.[w];
  if (esc) {
    const isOwn = (a: string) => a === esc.parent || a in ctx.own;
    const tokenOut = x.movements.filter((m) => m.mint !== NATIVE_SOL && m.delta < 0n);
    const tokenIn = x.movements.filter((m) => m.mint !== NATIVE_SOL && m.delta > 0n);
    const toOwn = outs.filter((t) => isOwn(t.to)), fromOwn = ins.filter((t) => isOwn(t.from));
    // output reaching the wallet straight from the venue, or unwrapped from this escrow
    const outputToParent = x.transfers.some((t) => t.to === esc.parent && t.mint !== esc.inputMint && (t.from === w || !(t.from in (ctx.escrows ?? {}))));
    // output arriving in the escrow (e.g. wSOL from the venue), even if it is unwrapped to the wallet in the same transaction
    const outputIn = ins.some((t) => t.mint !== esc.inputMint && !isOwn(t.from));
    // the INPUT going back to an own wallet is a return; the OUTPUT going to the wallet is part of a fill
    const inputToOwn = toOwn.some((t) => t.mint === esc.inputMint);
    const inputToMarket = outs.some((t) => t.mint === esc.inputMint && !isOwn(t.to));
    if (tokenOut.length && inputToMarket && !inputToOwn && (tokenIn.length || outputToParent || outputIn))
      return res("dca_fill", `escrow ${short(w)}: input swapped${outputToParent ? ", output to wallet" : ", output kept in escrow"}`, progs,
        { counterpartyLabel: "Jupiter Recurring fill" });
    if (toOwn.length) return res("escrow_return", `escrow ${short(w)} → own wallet ${ctx.own[toOwn[0]!.to] ?? short(toOwn[0]!.to)}`, progs, { counterparty: toOwn[0]!.to });
    if (fromOwn.length) return res("escrow_fund", `own wallet ${ctx.own[fromOwn[0]!.from] ?? short(fromOwn[0]!.from)} → escrow ${short(w)}`, progs, { counterparty: fromOwn[0]!.from });
    if (!x.movements.length) return res("fee_only", `escrow ${short(w)}: no balance change`, progs);
    return res("unknown", `escrow ${short(w)}: pattern not recognised`, progs, { notes: "review: escrow transaction" });
  }

  // 2. Jupiter Perps program, sub-typed by its instruction names in the logs.
  if (x.programs.includes(PROGRAMS.jupiterPerps)) {
    const n = x.instructionNames.join(",");
    const used = [PROGRAMS.jupiterPerps];
    if (/Liquidat/i.test(n)) return res("perps_close", `perps logs: ${n}`, used, { notes: "liquidation" });
    if (/Collateral/i.test(n)) return res("perps_collateral", `perps logs: ${n}`, used);
    // A position-request account closed with no Decrease/Increase in the same tx = cancel / rent refund (escrow returned),
    // e.g. a limit order cancelled by the owner or a TP/SL request removed. Not a disposal.
    if (/ClosePositionRequest/i.test(n) && !/Decrease|Increase|ClosePosition(?!Request)/i.test(n))
      return res("perps_request_cancel", `perps logs: ${n}`, used, { notes: "position request closed; escrow and rent refunded" });
    if (/Decrease|ClosePosition/i.test(n)) return res("perps_close", `perps logs: ${n}`, used);
    // Limit order placed: collateral moves into a request escrow owned by the wallet's position request. Not a disposal.
    if (/CreateLimitOrder/i.test(n)) return res("perps_limit_place", `perps logs: ${n}`, used, { notes: "limit order placed; collateral in request escrow" });
    if (/Increase/i.test(n)) return res("perps_open", `perps logs: ${n}`, used, { notes: /Tpsl/i.test(n) ? "opened with TP/SL" : "" });
    if (/Tpsl/i.test(n)) return res("perps_tpsl", `perps logs: ${n}`, used);
    return res("unknown", `perps program, unrecognised logs: ${n || "none"}`, used, { notes: "review: perps instruction not mapped" });
  }

  // 3. Jupiter Recurring (DCA): a co-signer from config, or a transfer to/from a known order account.
  const recSigner = x.signers.find((s) => ctx.recurringSigners.includes(s));
  const orderIn = ins.find((t) => ctx.dcaOrders.has(t.from));
  // a transfer to a known order account, or to a synced escrow sub-account (so a reclassify can always re-learn it)
  const orderOut = outs.find((t) => ctx.dcaOrders.has(t.to) || !!ctx.escrows?.[t.to]);
  // a transaction co-signed by one of THIS wallet's synced escrows (fills via the aggregator, escrow account closes)
  const escSigner = x.signers.find((s) => ctx.escrows?.[s]?.parent === w);
  if (recSigner || orderIn || orderOut || escSigner) {
    const used = recSigner ? [recSigner] : [];
    // value coming back from a SYNCED escrow is an own-account transfer: the fill itself is recorded on the escrow
    if (orderIn && ctx.escrows?.[orderIn.from])
      return res("dca_withdraw", `from synced DCA escrow ${short(orderIn.from)} (transfer, not a disposal)`, used,
        { counterparty: orderIn.from, counterpartyLabel: "Jupiter Recurring order" });
    if (orderIn) {
      const order = ctx.dcaOrders.get(orderIn.from)!;
      const backToInput = orderIn.mint === order.inputMint;
      return res(backToInput ? "dca_withdraw" : "dca_fill", `transfer from DCA order ${short(orderIn.from)}`, used,
        { counterparty: orderIn.from, counterpartyLabel: "Jupiter Recurring order" });
    }
    const dep = outs.find((t) => t.kind === "token" && !(t.to in ctx.own)) ?? orderOut;
    if (dep && x.walletSigned) {
      return res("dca_deposit", `Jupiter Recurring co-signer ${recSigner ? short(recSigner) : "-"}; ${short(w)} → order ${short(dep.to)}`, used,
        { counterparty: dep.to, counterpartyLabel: "Jupiter Recurring order", learnedOrder: { account: dep.to, inputMint: dep.mint } });
    }
    // output delivered straight to the wallet during a fill of a SYNCED escrow: part of that fill, recorded there
    if (x.transfers.some((t) => ctx.escrows?.[t.from] || ctx.escrows?.[t.to]))
      return res("dca_withdraw", "output of a synced DCA escrow fill (recorded on the escrow)", used, { counterpartyLabel: "Jupiter Recurring order" });
    // escrow-signed, nothing transferred, only SOL coming in: an escrow token account closed, rent back to the wallet
    if (escSigner && !x.walletSigned && !tokenMoves.length && solNet > 0n)
      return res("dca_withdraw", `escrow ${short(escSigner)} account closed; rent back`, used, { counterparty: escSigner, counterpartyLabel: "Jupiter Recurring order" });
    const gotSol = solNet > 0n || net(WSOL_MINT) > 0n;
    if (!x.walletSigned && gotSol) return res("dca_fill", `Jupiter Recurring co-signer ${short(recSigner ?? "")}, SOL received`, used, { counterpartyLabel: "Jupiter Recurring" });
    return res("unknown", "Jupiter Recurring signer present, pattern not mapped", used, { notes: "review: recurring pattern" });
  }

  // 4. Jupiter aggregator swap signed by this wallet.
  if (x.programs.includes(PROGRAMS.jupiterAggregator) && x.walletSigned) {
    const legs = x.movements.map((m) => `${m.mint === NATIVE_SOL ? "SOL" : short(m.mint)} ${m.delta > 0n ? "+" : ""}${m.delta}`).join(", ");
    const venues = x.programs.filter((p) => !Object.values(PROGRAMS).includes(p as never));
    return res("swap", "Jupiter aggregator, wallet signed", [PROGRAMS.jupiterAggregator, ...venues], { notes: legs });
  }

  // 4b. DFlow aggregator swap signed by this wallet: one asset given, another received (the wallet's net movements).
  if (x.programs.includes(PROGRAMS.dflowAggregator) && x.walletSigned) {
    const used = [PROGRAMS.dflowAggregator];
    const gave = x.movements.filter((m) => m.delta < 0n && !(m.mint === NATIVE_SOL && x.feePayer === w && m.delta === -x.feeLamports));
    const got = x.movements.filter((m) => m.delta > 0n);
    if (!gave.length || !got.length || gave.some((g) => got.some((r) => r.mint === g.mint)))
      return res("unknown", "DFlow aggregator, not a two-sided swap", used, { notes: "review: DFlow transaction" });
    const legs = x.movements.map((m) => `${m.mint === NATIVE_SOL ? "SOL" : short(m.mint)} ${m.delta > 0n ? "+" : ""}${m.delta}`).join(", ");
    const venues = x.programs.filter((p) => !Object.values(PROGRAMS).includes(p as never));
    return res("swap", "DFlow aggregator, wallet signed", [...used, ...venues], { notes: legs });
  }

  // 4c. Jupiter order engine fill (modelled on 4b). A swap only if it succeeded (a failed one stopped at
  //     rule 1), the log shows "Instruction: Fill", this wallet signed it, and the wallet has exactly one coin out and one
  //     different coin in. Native and wrapped SOL are one leg; the network fee the wallet paid and the rent it paid for its
  //     own new token accounts are not legs (pool/events.ts keeps both apart). No part of the coin given may come back, nor
  //     part of the coin received leave, in the same transaction. Anything else: unknown (held); a leg is never dropped.
  if (x.programs.includes(PROGRAMS.jupiterOrderEngine)) {
    const used = [PROGRAMS.jupiterOrderEngine];
    const no = (why: string) => res("unknown", `Jupiter order engine: ${why}`, used, { notes: "review: Jupiter order-engine transaction" });
    if (!x.walletSigned) return no("not signed by this wallet");
    if (!x.instructionNames.includes("Fill")) return no('no "Instruction: Fill" in the log');
    const coin = (mint: string) => (mint === NATIVE_SOL || mint === WSOL_MINT ? "SOL" : mint);
    const name = (c: string) => (c === "SOL" ? "SOL" : MINTS[c]?.symbol ?? short(c));
    const legs = new Map<string, bigint>();
    for (const m of x.movements) legs.set(coin(m.mint), (legs.get(coin(m.mint)) ?? 0n) + m.delta);
    legs.set("SOL", (legs.get("SOL") ?? 0n) + (x.feePayer === w ? x.feeLamports : 0n) + (x.ownRentPaid ?? 0n));
    const moved = [...legs].filter(([, d]) => d !== 0n);
    const desc = moved.map(([c, d]) => `${name(c)} ${d > 0n ? "+" : ""}${d}`).join(", ") || "nothing";
    const gave = moved.filter(([, d]) => d < 0n), got = moved.filter(([, d]) => d > 0n);
    if (gave.length !== 1 || got.length !== 1) return no(`not exactly one coin out and one different coin in (${desc})`);
    const [g] = gave[0]!, [r] = got[0]!;
    // the coin given going back up on ANY account of ours, from the balances before and after, with or without a visible
    // transfer: not a clean swap
    const up = givenCameBack(x, g, ctx);
    if (up > 0n) return no(`the ${name(g)} given went back up on an account of ours (+${up}) (${desc})`);
    if (x.transfers.some((t) => t.to === w && t.from !== w && coin(t.mint) === g && t.amount > 0n)) return no(`a leftover of ${name(g)} came back to the wallet (${desc})`);
    if (x.transfers.some((t) => t.from === w && t.to !== w && coin(t.mint) === r && t.amount > 0n)) return no(`a leftover of ${name(r)} left the wallet (${desc})`);
    const venues = x.programs.filter((p) => !Object.values(PROGRAMS).includes(p as never));
    return res("swap", "Jupiter order engine fill, wallet signed", [...used, ...venues], { notes: desc });
  }

  // 5. Between the owner's own wallets: never a disposal.
  const ownOther = [...ins.map((t) => t.from), ...outs.map((t) => t.to)].find((a) => a in ctx.own && a !== w);
  if (ownOther) return res("internal_transfer", `transfer with own wallet ${ctx.own[ownOther]}`, [PROGRAMS.system], { counterparty: ownOther, counterpartyLabel: ctx.own[ownOther] ?? null });

  // 6. Exchange deposits / withdrawals.
  const exIn = ins.find((t) => t.from in ctx.exchanges);
  if (exIn) {
    const ex = ctx.exchanges[exIn.from]!;
    return res("deposit_from_exchange", `received from exchange address ${short(exIn.from)}`, exIn.kind === "sol" ? [PROGRAMS.system] : [PROGRAMS.token],
      { counterparty: exIn.from, counterpartyLabel: ex.label, notes: ex.confirmed ? "" : "exchange label not yet confirmed" });
  }
  const exOut = outs.find((t) => t.to in ctx.exchanges);
  if (exOut) {
    const ex = ctx.exchanges[exOut.to]!;
    return res("withdraw_to_exchange", `sent to exchange address ${short(exOut.to)}`, exOut.kind === "sol" ? [PROGRAMS.system] : [PROGRAMS.token],
      { counterparty: exOut.to, counterpartyLabel: ex.label });
  }

  // 7. Dust: tiny unsolicited SOL receipt, nothing else.
  if (!x.walletSigned && tokenMoves.length === 0 && solNet > 0n && solNet <= BigInt(ctx.dustMaxLamports)) {
    const from = ins[0]?.from ?? x.feePayer;
    return res("dust_spam", `unsolicited receipt of ${solNet} lamports (≤ ${ctx.dustMaxLamports})`, [PROGRAMS.system],
      { counterparty: from, notes: "flagged, kept; likely address poisoning" });
  }

  // 7b. A small unrequested SOL receipt: above the dust limit and under 0.001 SOL, not signed or paid
  //     for by the wallet, nothing else moved. Received at market value, labelled, no alert. 0.001 SOL or more: unknown.
  if (!x.walletSigned && x.feePayer !== w && tokenMoves.length === 0 && solNet > BigInt(ctx.dustMaxLamports) && solNet < BigInt(SMALL_RECEIPT_MAX_LAMPORTS)) {
    const from = ins[0]?.from ?? x.feePayer;
    return res("small_receipt", `unrequested receipt of ${Number(solNet) / 1e9} SOL (under ${SMALL_RECEIPT_MAX_LAMPORTS / 1e9} SOL) from ${short(from)}`, [PROGRAMS.system],
      { counterparty: from, notes: "small unrequested receipt: received at market value, no alert" });
  }

  // 8. Fee only: wallet signed and the only change is the fee it paid.
  if (x.walletSigned && tokenMoves.length === 0 && solNet === (x.feePayer === w ? -x.feeLamports : 0n)) {
    return res("fee_only", "only the network fee moved", progs);
  }

  // 8b. No effect: no wallet of ours signed it and no balance of ours changed at all (spam, e.g. a
  //     compressed NFT minted to the wallet): listed, nothing booked. A movement or a signature of ours: never this. Last
  //     of the rules, so a keeper's perps or recurring transaction (handled above) is never taken for it.
  //     Only for known spam: also every program in it, outer and inner, is on the known spam list
  //     (config.ts KNOWN_SPAM_PROGRAMS) and at least one is Bubblegum. Anything else stays unknown and is flagged.
  const ours = (a: string) => a in ctx.own || !!ctx.escrows?.[a];
  const untouched = !x.signers.some(ours) && x.feePayer !== w && !x.movements.length && !x.transfers.some((t) => t.amount > 0n && (ours(t.from) || ours(t.to)))
    && !(x.balances ?? []).some((b) => ours(b.owner) && (b.pre !== b.post || b.preLamports !== b.postLamports));
  const notOnList = x.programs.filter((p) => !KNOWN_SPAM_PROGRAMS.includes(p));
  if (untouched && !notOnList.length && x.programs.includes(BUBBLEGUM))
    return res("no_effect", "not signed by any wallet of ours; no balance of ours changed; known spam (Bubblegum)", progs, { notes: "no effect: listed, nothing booked" });

  // 9. Anything else needs a human.
  const cp = ins[0]?.from ?? outs[0]?.to ?? null;
  const why = !untouched ? "" : notOnList.length ? ` (touches nothing of ours, but not known spam: ${notOnList.map(short).join(", ")} not on the spam list)`
    : " (touches nothing of ours, but not known spam: no Bubblegum)";
  return res("unknown", `no rule matched${why}`, progs, { counterparty: cp, notes: "review" });
}

/** How much of the coin given (`coin`: "SOL" for native and wrapped SOL, else a mint) went UP on any account of ours in
 *  this transaction, from the balances before and after (pure). Ours: a wallet of ours or an escrow of ours, and every
 *  token account they own. For SOL: wrapped SOL up on a token account of ours, plus native SOL up on a wallet of ours
 *  beyond what our own token accounts closed here give back of their own: their rent, and the wrapped SOL that was ours
 *  in them before and not sold (what they held less what visibly left them for an account not ours). Wrapped SOL sent
 *  INTO one before it closes is not ours before: it counts as coming back. No visible outflow: none of it counts as ours
 *  (flagged rather than guessed). */
export function givenCameBack(x: Extracted, coin: string, ctx: Context): bigint {
  const ours = (a: string) => a in ctx.own || !!ctx.escrows?.[a];
  const bal = x.balances ?? [];
  const rise = (b: { pre: bigint; post: bigint }) => (b.post > b.pre ? b.post - b.pre : 0n);
  if (coin !== "SOL") return bal.filter((b) => b.mint === coin && b.mint !== NATIVE_SOL && ours(b.owner)).reduce((s, b) => s + rise(b), 0n);
  const wrapped = bal.filter((b) => b.mint === WSOL_MINT && ours(b.owner)).reduce((s, b) => s + rise(b), 0n);
  const native = bal.filter((b) => b.mint === NATIVE_SOL && ours(b.account)).reduce((s, b) => s + rise(b), 0n);
  // what our own token accounts closed here give back of their own: rent, and for wrapped SOL the remainder not sold
  const oursAcct = new Set(bal.filter((b) => b.mint !== NATIVE_SOL && ours(b.owner)).map((b) => b.account));
  const closedOwn = bal.filter((b) => b.mint !== NATIVE_SOL && ours(b.owner) && b.preLamports > 0n && b.postLamports === 0n).reduce((s, b) => {
    if (b.mint !== WSOL_MINT) return s + b.preLamports;
    const out = x.transfers.filter((t) => t.fromAccount === b.account && t.mint === WSOL_MINT && !(t.toAccount && (oursAcct.has(t.toAccount) || ours(t.toAccount)))).reduce((q, t) => q + t.amount, 0n);
    const remainder = out > 0n && b.pre > out ? b.pre - out : 0n;
    return s + (b.preLamports - b.pre) + remainder;
  }, 0n);
  return wrapped + (native > closedOwn ? native - closedOwn : 0n);
}
