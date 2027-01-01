// Pure classification of one transaction from one wallet's point of view.
// Rules are applied in order; the first match wins. Each result records the rule and program ids it used.
import { NATIVE_SOL, PROGRAMS, WSOL_MINT } from "./config.js";
import type { Extracted } from "./extract.js";

export type TxType =
  | "deposit_from_exchange" | "withdraw_to_exchange" | "internal_transfer" | "swap"
  | "perps_open" | "perps_close" | "perps_collateral" | "perps_tpsl" | "perps_limit_place" | "perps_request_cancel"
  | "dca_deposit" | "dca_fill" | "dca_withdraw" | "escrow_fund" | "escrow_return"
  | "sponsor_loan" | "sponsor_repay"
  | "fee_only" | "dust_spam" | "small_receipt" | "unknown";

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

  // 9. Anything else needs a human.
  const cp = ins[0]?.from ?? outs[0]?.to ?? null;
  return res("unknown", "no rule matched", progs, { counterparty: cp, notes: "review" });
}
