// Sponsored swaps, linked across transactions for ONE wallet. Pure.
// A sponsor lends the wallet SOL (so it can pay for a swap), the wallet swaps, and then repays the sponsor in a
// transaction both of them sign. Each of the three is classified on its own first (loan and repayment come out as
// "unknown"; a loan under 0.001 SOL as "small_receipt"). They are linked only if ALL of these hold, and only if exactly
// one match exists:
//  - loan: a single SOL receipt from the sponsor, nothing else moved, and the wallet did not sign;
//  - swap: a transaction already classified "swap" for this wallet;
//  - repayment: co-signed by the same sponsor and the wallet; SOL only, no tokens move; exactly the loan amount goes
//    back to the sponsor; the fee, if any, is ONE other transfer of at most 0.001 SOL, to the sponsor or to one other
//    address (a third-address fee is recorded on the link for review); any SOL that came back (rent from a closed
//    account) is at most 0.005 SOL;
//  - loan <= swap <= repayment in time, all within 60 seconds.
// Anything else stays as it was classified (unknown for review).
import type { Classification, SponsorLink } from "./classify.js";
import { NATIVE_SOL } from "./config.js";
import type { Extracted } from "./extract.js";

export const SPONSOR_WINDOW_S = 60;
export const SPONSOR_MAX_FEE = 1_000_000n;     // 0.001 SOL
export const SPONSOR_MAX_RENT = 5_000_000n;    // 0.005 SOL

interface Row { x: Extracted; c: Classification }
const short = (a: string) => `${a.slice(0, 6)}…`;
const sol = (l: bigint) => (Number(l) / 1e9).toFixed(9);

function asLoan(r: Row): { sponsor: string; amount: bigint } | null {
  const { x, c } = r, w = x.wallet;
  // a loan under 0.001 SOL is classified on its own as a small unrequested receipt: it can still be a sponsor's loan
  if ((c.type !== "unknown" && c.type !== "small_receipt") || x.status !== "ok" || x.walletSigned) return null;
  if (x.movements.length !== 1 || x.movements[0]!.mint !== NATIVE_SOL || x.movements[0]!.delta <= 0n) return null;
  const ins = x.transfers.filter((t) => t.to === w && t.from !== w), outs = x.transfers.filter((t) => t.from === w && t.to !== w);
  if (ins.length !== 1 || outs.length || ins[0]!.kind !== "sol" || ins[0]!.amount !== x.movements[0]!.delta) return null;
  return { sponsor: ins[0]!.from, amount: ins[0]!.amount };
}

function asRepay(r: Row, sponsor: string, loan: bigint): { fee: bigint; rent: bigint; feeTo: string | null } | null {
  const { x, c } = r, w = x.wallet;
  if (c.type !== "unknown" || x.status !== "ok" || !x.walletSigned || !x.signers.includes(sponsor)) return null;
  if (x.movements.some((m) => m.mint !== NATIVE_SOL)) return null;
  const outs = x.transfers.filter((t) => t.from === w && t.to !== w);
  if (!outs.length || outs.some((t) => t.kind !== "sol")) return null;                       // SOL only
  const exact = outs.findIndex((t) => t.to === sponsor && t.amount === loan);
  if (exact < 0) return null;                                                                 // the exact loan amount back to the sponsor
  // the fee: at most ONE other transfer, to the sponsor or to one other address, of at most 0.001 SOL
  const extra = outs.filter((_, i) => i !== exact);
  if (extra.length > 1) return null;
  const fee = extra[0]?.amount ?? 0n;
  if (fee > SPONSOR_MAX_FEE) return null;
  const networkFee = x.feePayer === w ? x.feeLamports : 0n;
  const solNet = x.movements.find((m) => m.mint === NATIVE_SOL)?.delta ?? 0n;
  const rent = solNet + loan + fee + networkFee;                                              // what came back besides
  if (rent < 0n || rent > SPONSOR_MAX_RENT) return null;                                      // < 0: something else left
  return { fee, rent, feeTo: extra[0]?.to ?? null };
}

/** a ran no later than b (same slot is allowed: the order inside a slot is not stored). */
const notAfter = (a: Extracted, b: Extracted) => a.slot <= b.slot && a.blockTime <= b.blockTime;

/** New classifications for the rows of each linked sponsored swap, keyed by signature. Rows must all be the same wallet's. */
export function linkSponsoredSwaps(rows: Row[]): Map<string, Classification> {
  const out = new Map<string, Classification>();
  const wallet = rows[0]?.x.wallet;
  if (!wallet || rows.some((r) => r.x.wallet !== wallet)) return out;
  const triples: { loan: Row; swap: Row; repay: Row; sponsor: string; amount: bigint; fee: bigint; rent: bigint; feeTo: string | null }[] = [];
  for (const loan of rows) {
    const l = asLoan(loan);
    if (!l) continue;
    for (const swap of rows) {
      if (swap === loan || swap.c.type !== "swap" || !swap.x.walletSigned || !notAfter(loan.x, swap.x)) continue;
      for (const repay of rows) {
        if (repay === loan || repay === swap || !notAfter(swap.x, repay.x)) continue;
        if (repay.x.blockTime - loan.x.blockTime > SPONSOR_WINDOW_S) continue;
        const p = asRepay(repay, l.sponsor, l.amount);
        if (p) triples.push({ loan, swap, repay, sponsor: l.sponsor, amount: l.amount, ...p });
      }
    }
  }
  // exactly one match: a loan, swap or repayment that appears in more than one candidate is not linked at all
  const uses = new Map<Row, number>();
  for (const t of triples) for (const r of [t.loan, t.swap, t.repay]) uses.set(r, (uses.get(r) ?? 0) + 1);
  for (const t of triples) {
    if ([t.loan, t.swap, t.repay].some((r) => uses.get(r) !== 1)) continue;
    const base = { sponsor: t.sponsor, loan: t.loan.x.signature, swap: t.swap.x.signature, repay: t.repay.x.signature,
      loanLamports: t.amount.toString(), feeLamports: t.fee.toString(), rentLamports: t.rent.toString(),
      feeRecipient: t.feeTo, feeToThirdAddress: t.feeTo !== null && t.feeTo !== t.sponsor };
    const link = (role: SponsorLink["role"]): SponsorLink => ({ role, ...base });
    const third = base.feeToThirdAddress ? ` to third address ${short(t.feeTo!)} (review)` : "";
    const tag = `sponsored swap ${short(t.swap.x.signature)}: loan ${sol(t.amount)} SOL from ${short(t.sponsor)}, fee ${sol(t.fee)} SOL${third}, rent back ${sol(t.rent)} SOL`;
    out.set(t.loan.x.signature, { ...t.loan.c, type: "sponsor_loan", counterparty: t.sponsor, counterpartyLabel: "swap sponsor",
      rule: `loan from sponsor ${short(t.sponsor)}, repaid in ${short(t.repay.x.signature)}`, notes: `${tag}. Not income, not a disposal.`, link: link("loan") });
    out.set(t.swap.x.signature, { ...t.swap.c, notes: `${t.swap.c.notes}; ${tag}`, link: link("swap") });
    out.set(t.repay.x.signature, { ...t.repay.c, type: "sponsor_repay", counterparty: t.sponsor, counterpartyLabel: "swap sponsor",
      rule: `repays loan ${short(t.loan.x.signature)} to sponsor ${short(t.sponsor)}`, notes: `${tag}. Fee and rent are booked on the swap.`, link: link("repay") });
  }
  return out;
}
