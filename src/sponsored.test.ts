// Sponsored swaps: a sponsor lends the wallet SOL (the wallet does not sign), the wallet swaps, then repays the sponsor
// in a transaction both sign. Linked only when every rule holds and exactly one match exists; anything else stays as
// classified on its own (unknown for review). Synthetic transactions only, shaped like a USDC -> SOL swap via DFlow.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { poolVsHoldings } from "./pool.js";
import { classify, type Classification, type Context } from "./ledger/classify.js";
import { PROGRAMS, USDC_MINT } from "./ledger/config.js";
import { extract, type Extracted } from "./ledger/extract.js";
import { linkSponsoredSwaps } from "./ledger/sponsor.js";

const W = "SynWa11etXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const SPONSOR = "SynSponsorXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const OTHER = "SynOtherXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const VENUE = "VenueAmmXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const ctx: Context = { own: { [W]: "SYN" }, exchanges: {}, recurringSigners: [], dustMaxLamports: 10_000, dcaOrders: new Map() };

const LOAN = 50_000_000;
const T0 = 1796000000;
const solXfer = (from: string, to: string, lamports: number) =>
  ({ programId: PROGRAMS.system, parsed: { type: "transfer", info: { source: from, destination: to, lamports } } });
const tokXfer = (src: string, dst: string, authority: string, mint: string, amount: number) =>
  ({ programId: PROGRAMS.token, parsed: { type: "transferChecked", info: { source: src, destination: dst, authority, mint, tokenAmount: { amount: String(amount) } } } });
const closeAcc = (account: string) => ({ programId: PROGRAMS.token, parsed: { type: "closeAccount", info: { account, destination: W, owner: W } } });

let n = 0;
interface Raw { keys: { pubkey: string; signer?: boolean }[]; fee: number; wSol: [number, number]; usdc?: [number, number]; ix: unknown[]; slot?: number; t?: number; logs?: string[]; sig?: string }
function raw(o: Raw) {
  const wi = o.keys.findIndex((k) => k.pubkey === W);
  const pre = o.keys.map((_, i) => (i === wi ? o.wSol[0] : 0)), post = o.keys.map((_, i) => (i === wi ? o.wSol[1] : 0));
  const ata = o.keys.findIndex((k) => k.pubkey === "SynUserUsdcAta");
  const tb = (f: 0 | 1) => (o.usdc && ata >= 0 ? [{ accountIndex: ata, owner: W, mint: USDC_MINT, uiTokenAmount: { amount: String(o.usdc[f]) } }] : []);
  return {
    slot: o.slot ?? 100, blockTime: o.t ?? T0, version: 0,
    transaction: { signatures: [o.sig ?? `SynSig${++n}`], message: { accountKeys: o.keys.map((k) => ({ pubkey: k.pubkey, signer: !!k.signer })), instructions: o.ix } },
    meta: { err: null, fee: o.fee, preBalances: pre, postBalances: post, preTokenBalances: tb(0), postTokenBalances: tb(1), innerInstructions: [], logMessages: o.logs ?? [] },
  };
}

const SWAP_FEE = 118_765, SOL_OUT = 6_543_210_987;      // wSOL received from the venue, unwrapped
const loanTx = (o: { amount?: number; from?: string; t?: number; signed?: boolean } = {}) => {
  const amount = o.amount ?? LOAN, from = o.from ?? SPONSOR;
  return raw({ keys: [{ pubkey: from, signer: true }, { pubkey: W, signer: !!o.signed }], fee: 5000, wSol: [0, amount], ix: [solXfer(from, W, amount)], t: o.t });
};
const swapTx = (o: { t?: number; pre?: number } = {}) => {
  const pre = o.pre ?? LOAN;
  return raw({ keys: [{ pubkey: W, signer: true }, { pubkey: "SynUserUsdcAta" }, { pubkey: "SynPoolUsdcAta" }, { pubkey: VENUE }], fee: SWAP_FEE,
    wSol: [pre, pre - SWAP_FEE + SOL_OUT], usdc: [400_123_456, 0], t: o.t, logs: ["Program log: Instruction: Swap2"],
    ix: [{ programId: PROGRAMS.dflowAggregator, accounts: [], data: "" }, { programId: VENUE, accounts: [], data: "" },
      tokXfer("SynUserUsdcAta", "SynPoolUsdcAta", W, USDC_MINT, 400_123_456)] });
};
/** Repayment: the wallet pays `pays` (recipient, lamports) and gets `rent` back from a closed account; the sponsor pays the network fee. */
const repayTx = (o: { pays?: [string, number][]; rent?: number; t?: number; cosigner?: string; pre?: number } = {}) => {
  const pays = o.pays ?? [[SPONSOR, LOAN], [SPONSOR, 31_337]];
  const rent = o.rent ?? 812_345, pre = o.pre ?? LOAN - SWAP_FEE + SOL_OUT;
  const paid = pays.reduce((s, [, l]) => s + l, 0);
  const cosigner = o.cosigner ?? SPONSOR;
  return raw({ keys: [{ pubkey: cosigner, signer: true }, { pubkey: W, signer: true }, { pubkey: "SynOldUsdcAta" }, ...pays.filter(([a]) => a !== cosigner).map(([pubkey]) => ({ pubkey }))],
    fee: 10_000, wSol: [pre, pre - paid + rent], t: o.t, logs: ["Program log: Instruction: TransferWithWindow"],
    ix: [closeAcc("SynOldUsdcAta"), ...pays.map(([to, l]) => solXfer(W, to, l))] });
};

const rows = (...txs: ReturnType<typeof raw>[]) => txs.map((tx) => { const x = extract(tx, W); return { x, c: classify(x, ctx) }; });
/** Type per row after linking (unlinked rows keep their own classification). */
function link(rs: { x: Extracted; c: Classification }[]) {
  const out = linkSponsoredSwaps(rs);
  return rs.map((r) => out.get(r.x.signature) ?? r.c);
}

test("sponsored swap: loan + swap + repayment are linked; the loan is not income and the swap carries the link", () => {
  const rs = rows(loanTx(), swapTx(), repayTx());
  assert.deepEqual(rs.map((r) => r.c.type), ["unknown", "swap", "unknown"], "on their own: loan and repayment are unknown");
  const [loan, swap, repay] = link(rs);
  assert.equal(loan!.type, "sponsor_loan");
  assert.equal(swap!.type, "swap");
  assert.equal(repay!.type, "sponsor_repay");
  for (const c of [loan!, swap!, repay!]) {
    assert.equal(c.link?.sponsor, SPONSOR);
    assert.equal(c.link?.loan, rs[0]!.x.signature);
    assert.equal(c.link?.swap, rs[1]!.x.signature);
    assert.equal(c.link?.repay, rs[2]!.x.signature);
    assert.equal(c.link?.loanLamports, "50000000");
    assert.equal(c.link?.feeLamports, "31337");
    assert.equal(c.link?.rentLamports, "812345");
    assert.equal(c.link?.feeRecipient, SPONSOR);
    assert.equal(c.link?.feeToThirdAddress, false);
  }
  assert.deepEqual([loan!.link!.role, swap!.link!.role, repay!.link!.role], ["loan", "swap", "repay"]);
  assert.equal(loan!.counterparty, SPONSOR);
  // the order rows are handed over in does not matter
  const shuffled = link([rs[2]!, rs[0]!, rs[1]!]);
  assert.deepEqual(shuffled.map((c) => c.type), ["sponsor_repay", "sponsor_loan", "swap"]);
  // limits are inclusive: a fee of exactly 0.001 SOL and rent of exactly 0.005 SOL still link
  const edge = link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [SPONSOR, 1_000_000]], rent: 5_000_000 })));
  assert.deepEqual(edge.map((c) => c.type), ["sponsor_loan", "swap", "sponsor_repay"]);
  // no fee and no rent: still a link
  const bare = link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN]], rent: 0 })));
  assert.deepEqual(bare.map((c) => c.type), ["sponsor_loan", "swap", "sponsor_repay"]);
  assert.equal(bare[2]!.link?.feeRecipient, null);
  assert.equal(bare[2]!.link?.feeToThirdAddress, false);
});

const unlinked = (cs: Classification[]) => {
  for (const c of cs) assert.equal(c.link, undefined);
  assert.ok(!cs.some((c) => c.type === "sponsor_loan" || c.type === "sponsor_repay"), cs.map((c) => c.type).join(","));
};

test("sponsored swap: no link for a wrong repayment (not the exact loan amount)", () => {
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN - 1_000_000], [SPONSOR, 31_337]] }))));
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN + 31_337]] }))));   // loan + fee in one payment: no exact loan amount
});

test("sponsored swap: no link for a fee over 0.001 SOL", () => {
  const cs = link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [SPONSOR, 1_000_001]] })));
  unlinked(cs);
  assert.deepEqual(cs.map((c) => c.type), ["unknown", "swap", "unknown"]);
});

const THIRD = "SynThirdXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

test("sponsored swap: fee to ONE other address (the shape of the real 25 Dec repayment) links, flagged for review", () => {
  const cs = link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [OTHER, 31_337]] })));
  assert.deepEqual(cs.map((c) => c.type), ["sponsor_loan", "swap", "sponsor_repay"]);
  for (const c of cs) {
    assert.equal(c.link?.feeLamports, "31337");
    assert.equal(c.link?.rentLamports, "812345");
    assert.equal(c.link?.feeRecipient, OTHER);
    assert.equal(c.link?.feeToThirdAddress, true);
  }
  assert.match(cs[2]!.notes, /third address SynOth… \(review\)/);
  // the limit still holds for a third-address fee: exactly 0.001 SOL links
  const edge = link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [OTHER, 1_000_000]] })));
  assert.deepEqual(edge.map((c) => c.type), ["sponsor_loan", "swap", "sponsor_repay"]);
});

test("sponsored swap: no link when the fee goes to two other addresses, or is split", () => {
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [OTHER, 15_000], [THIRD, 16_337]] }))));
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [SPONSOR, 15_000], [OTHER, 16_337]] }))));
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [SPONSOR, 15_000], [SPONSOR, 16_337]] }))));
});

test("sponsored swap: no link when the fee to the other address is over 0.001 SOL", () => {
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[SPONSOR, LOAN], [OTHER, 1_000_001]] }))));
});

test("sponsored swap: no link when the loan is returned to the wrong address", () => {
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[OTHER, LOAN], [SPONSOR, 31_337]] }))));
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[OTHER, LOAN]] }))));
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ pays: [[OTHER, LOAN], [OTHER, 31_337]] }))));
});

test("sponsored swap: no link when the swap is missing", () => {
  const cs = link(rows(loanTx(), repayTx({ pre: LOAN })));
  unlinked(cs);
  assert.deepEqual(cs.map((c) => c.type), ["unknown", "unknown"]);
});

test("sponsored swap: no link for other breaches (rent, signers, timing, a second match)", () => {
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ rent: 5_000_001 }))));                       // rent over 0.005 SOL
  unlinked(link(rows(loanTx({ signed: true }), swapTx(), repayTx())));                           // loan signed by the wallet
  unlinked(link(rows(loanTx(), swapTx(), repayTx({ cosigner: OTHER }))));                        // repayment not co-signed by the sponsor
  unlinked(link(rows(loanTx(), swapTx({ t: T0 + 30 }), repayTx({ t: T0 + 61 }))));              // repayment 61 s after the loan
  unlinked(link(rows(loanTx({ t: T0 + 5 }), swapTx({ t: T0 }), repayTx({ t: T0 + 10 }))));      // swap before the loan
  // two loans from the same sponsor, either of which fits: not exactly one match
  unlinked(link(rows(loanTx(), loanTx({ t: T0 + 1 }), swapTx({ t: T0 + 2 }), repayTx({ t: T0 + 3 }))));
  // two swaps that could use the loan: not exactly one match
  unlinked(link(rows(loanTx(), swapTx(), swapTx({ t: T0 + 1 }), repayTx({ t: T0 + 2 }))));
});

// ---- pooling ----
const PRICE = 48;   // GBP per SOL, synthetic
const sol = (lamports: number) => Math.round((lamports / 1e9) * PRICE * 100) / 100;
function linkedRows(): TxRow[] {
  const rs = rows(loanTx(), swapTx(), repayTx());
  const out = linkSponsoredSwaps(rs);
  const legs = (x: Extracted) => x.movements.map((m) => ({ symbol: m.mint === USDC_MINT ? "USDC" : "SOL", deltaRaw: m.delta,
    gbp: m.mint === USDC_MINT ? Math.round(Number(m.delta) / 1e6 * 0.78 * 100) / 100 : sol(Number(m.delta)) }));
  return rs.map(({ x, c }) => { const l = out.get(x.signature) ?? c;
    return { signature: x.signature, wallet: W, label: "SYN", type: l.type, blockTime: x.blockTime, feeLamports: Number(x.feeLamports),
      walletPaidFee: x.feePayer === W, legs: legs(x), link: l.link }; });
}
// the USDC came from an exchange: bought for £312.00, deposited before the swap
const MANUAL: ManualRow[] = [{ id: "syn-usdc", kind: "acquisition", ts: T0 - 86_400, asset: "USDC", amount: "400.123456", costGbp: 312, location: "synthetic" }];
const DEPOSIT: TxRow = { signature: "SynDeposit", wallet: W, label: "SYN", type: "deposit_from_exchange", blockTime: T0 - 3600, feeLamports: 5000, walletPaidFee: false,
  legs: [{ symbol: "USDC", deltaRaw: 400_123_456n, gbp: 311.40 }] };
const priceAt = () => null;

test("sponsored swap pooling: loan not pooled, fee a small disposal and cost of the swap, rent added back to the swap; pool equals holdings", () => {
  const txs = [DEPOSIT, ...linkedRows()];
  assert.deepEqual(txs.map((t) => t.type), ["deposit_from_exchange", "sponsor_loan", "swap", "sponsor_repay"]);
  const { events, errors, warnings, holdings } = buildEvents(txs, MANUAL, priceAt);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  const loan = events.find((e) => e.kind === "sponsor_loan")!, swap = events.find((e) => e.kind === "swap")!, repay = events.find((e) => e.kind === "sponsor_repay")!;
  assert.deepEqual([loan.acqs.length, loan.disps.length], [0, 0], "the loan is not income and not a disposal");
  assert.deepEqual([repay.acqs.length, repay.disps.length], [0, 0], "the repayment's fee and rent are booked on the swap");
  const unit = sol(SOL_OUT - SWAP_FEE) / ((SOL_OUT - SWAP_FEE) / 1e9);            // £/SOL from the swap's own SOL leg
  const repayUnit = Math.abs(sol(-(LOAN + 31_337) + 812_345)) / ((LOAN + 31_337 - 812_345) / 1e9);
  const feeGbp = (31_337 / 1e9) * repayUnit, rentGbp = (812_345 / 1e9) * repayUnit;
  const fee = swap.disps.find((d) => d.id.endsWith(":sponsor-fee"))!;
  assert.equal(fee.token, "SOL"); assert.equal(fee.qty, 31_337);
  assert.ok(Math.abs(fee.proceeds - feeGbp) < 1e-9);
  const rent = swap.acqs.find((a) => a.id.endsWith(":rent"))!;
  assert.equal(rent.token, "SOL"); assert.equal(rent.qty, 812_345);
  assert.ok(Math.abs(rent.cost - rentGbp) < 1e-9);
  // the USDC disposal: SOL received, less the network fee and the sponsor fee, plus the rent returned
  const usdc = swap.disps.find((d) => d.token === "USDC")!;
  const expected = (SOL_OUT / 1e9) * unit - (SWAP_FEE / 1e9) * unit - feeGbp + rentGbp;
  assert.ok(Math.abs(usdc.proceeds - expected) < 1e-9, `${usdc.proceeds} vs ${expected}`);
  // pool equals holdings (exactly: the loan in and the loan out cancel)
  const res = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  const check = poolVsHoldings(res.pools, holdings);
  for (const c of check) assert.equal(c.diff, 0, `${c.token}: pooled ${c.pooled} vs held ${c.held}`);
  assert.equal(holdings.get("SOL"), SOL_OUT - SWAP_FEE + 812_345 - 31_337);
});

test("sponsored swap pooling: a repayment whose swap is not in the rows is an error, not silently pooled", () => {
  const [, , repay] = linkedRows();
  const { errors } = buildEvents([repay!], [], priceAt);
  assert.ok(errors.some((e) => /sponsor/.test(e) && /swap/.test(e)), errors.join("; "));
});
