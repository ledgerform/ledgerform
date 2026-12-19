// DCA order escrows synced as sub-accounts: classification, dated fills, transfers, cancel, checks (synthetic data).
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { NATIVE_SOL, PROGRAMS, USDC_MINT, WSOL_MINT } from "./ledger/config.js";
import type { Extracted, Movement, Transfer } from "./ledger/extract.js";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { poolVsHoldings } from "./pool.js";

const DCA = "FakeDcaWa11et111111111111111111111111111";
const ESC = "FakeEscrowOrder1111111111111111111111111";
const ESC2 = "FakeEscrowOrder2222222222222222222222222";
const KEEPER = "FakeKeeper111111111111111111111111111111";
const VAULT = "FakeJupiterVau1t11111111111111111111111";

// ---------- classification ----------
const ctx = (): Context => ({ own: { [DCA]: "DCA", [ESC]: "DCA-ESC1" }, exchanges: {}, recurringSigners: [KEEPER], dustMaxLamports: 10_000,
  dcaOrders: new Map([[ESC, { wallet: DCA, inputMint: USDC_MINT }]]), escrows: { [ESC]: { parent: DCA, inputMint: USDC_MINT } } });
const mv = (mint: string, delta: bigint): Movement => ({ mint, pre: 0n, post: delta, delta });
const tr = (mint: string, from: string, to: string, amount: bigint): Transfer => ({ kind: mint === NATIVE_SOL ? "sol" : "token", mint, from, to, amount });
const x = (wallet: string, movements: Movement[], transfers: Transfer[], signers = [KEEPER]): Extracted => ({ signature: "FakeSig1", wallet, slot: 1, blockTime: 1,
  version: "0", status: "ok", feeLamports: 5000n, feePayer: KEEPER, walletSigned: signers.includes(wallet), signers, programs: [PROGRAMS.token], instructionNames: [], movements, transfers });

test("escrow side: funding, fill (output kept or to wallet), return to wallet, unrecognised", () => {
  assert.equal(classify(x(ESC, [mv(USDC_MINT, 50_000_000n)], [tr(USDC_MINT, DCA, ESC, 50_000_000n)], [DCA, ESC, KEEPER]), ctx()).type, "escrow_fund");
  assert.equal(classify(x(ESC, [mv(USDC_MINT, -10_000_000n), mv(WSOL_MINT, 90_000_000n)], [tr(USDC_MINT, ESC, VAULT, 10_000_000n), tr(WSOL_MINT, VAULT, ESC, 90_000_000n)]), ctx()).type, "dca_fill");
  assert.equal(classify(x(ESC, [mv(USDC_MINT, -10_000_000n)], [tr(USDC_MINT, ESC, VAULT, 10_000_000n), tr(NATIVE_SOL, VAULT, DCA, 90_000_000n)]), ctx()).type, "dca_fill");
  assert.equal(classify(x(ESC, [mv(WSOL_MINT, -90_000_000n)], [tr(WSOL_MINT, ESC, DCA, 90_000_000n)]), ctx()).type, "escrow_return");
  assert.equal(classify(x(ESC, [mv(USDC_MINT, -10_000_000n)], [tr(USDC_MINT, ESC, VAULT, 10_000_000n)]), ctx()).type, "unknown");
});

test("wallet side: receipts from a synced escrow, or a fill's output delivered to the wallet, are own-account transfers", () => {
  assert.equal(classify(x(DCA, [mv(NATIVE_SOL, 90_000_000n)], [tr(WSOL_MINT, ESC, DCA, 90_000_000n)]), ctx()).type, "dca_withdraw");
  assert.equal(classify(x(DCA, [mv(NATIVE_SOL, 90_000_000n)], [tr(USDC_MINT, ESC, VAULT, 10_000_000n), tr(NATIVE_SOL, VAULT, DCA, 90_000_000n)]), ctx()).type, "dca_withdraw");
  // the funding deposit is still a dca_deposit on the wallet side
  assert.equal(classify(x(DCA, [mv(USDC_MINT, -50_000_000n)], [tr(USDC_MINT, DCA, ESC, 50_000_000n)], [DCA, ESC, KEEPER]), ctx()).type, "dca_deposit");
});

// ---------- pooling ----------
const price = (t: "SOL" | "USDC") => ({ gbp: t === "SOL" ? 40 : 0.8, source: "test" });
const lot: ManualRow = { id: "usdc-lot", kind: "acquisition", ts: 1797000000, asset: "USDC", amount: "100", costGbp: 80, location: "Example Exchange" };
let n = 0;
const row = (o: Partial<TxRow>): TxRow => ({ signature: `FakeSig${String(n++).padStart(8, "0")}`, wallet: DCA, label: "DCA", type: "dca_deposit", blockTime: 1797000000,
  feeLamports: 5000, walletPaidFee: false, legs: [], ...o });
const esc = (o: Partial<TxRow>, which = ESC): TxRow => row({ wallet: which, label: "DCA", escrowOf: DCA, ...o });
const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const day = 86_400;

function fundingPair(at: number, usdc: bigint, which = ESC): TxRow[] {
  const sig = `FakeFund${which.slice(-4)}${at}`;
  return [
    row({ signature: sig, type: "dca_deposit", blockTime: at, walletPaidFee: true, legs: [{ symbol: "USDC", deltaRaw: -usdc, gbp: -0.8 * Number(usdc) / 1e6 }, { symbol: "SOL", deltaRaw: -2_005_000n, gbp: -0.08 }] }),
    esc({ signature: sig, type: "escrow_fund", blockTime: at, legs: [{ symbol: "USDC", deltaRaw: usdc, gbp: 0.8 * Number(usdc) / 1e6 }] }, which),
  ];
}
const depositFromExchange = row({ type: "deposit_from_exchange", blockTime: 1797000100, legs: [{ symbol: "USDC", deltaRaw: 100_000_000n, gbp: 80 }] });

test("fills inside the escrow are dated disposals at their own prices; withdrawal is not an event; pool equals holdings", () => {
  const t0 = 1797001000;
  const txs = [depositFromExchange, ...fundingPair(t0, 36_000_000n),
    esc({ type: "dca_fill", blockTime: t0 + 2 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 240_000_000n, gbp: 9.6 }] }),
    esc({ type: "dca_fill", blockTime: t0 + 4 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 200_000_000n, gbp: 9.6 }] }),
    esc({ type: "dca_fill", blockTime: t0 + 6 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 160_000_000n, gbp: 9.6 }] }),
  ];
  const sigW = "FakeWithdraw1";
  txs.push(esc({ signature: sigW, type: "escrow_return", blockTime: t0 + 7 * day, legs: [{ symbol: "wSOL", deltaRaw: -600_000_000n, gbp: -24 }] }),
    row({ signature: sigW, type: "dca_withdraw", blockTime: t0 + 7 * day, legs: [{ symbol: "SOL", deltaRaw: 602_000_000n, gbp: 24.08 }] }));   // + rent back
  const b = buildEvents(txs, [lot], price);
  assert.deepEqual(b.errors, []);
  const fills = b.events.filter((e) => e.kind === "dca_fill");
  assert.equal(fills.length, 3);
  assert.deepEqual(fills.map((f) => f.date), ["2026-12-15", "2026-12-17", "2026-12-19"].map((d, i) => new Date((t0 + (i + 1) * 2 * day) * 1000).toLocaleDateString("en-CA", { timeZone: "Europe/London" })));
  for (const f of fills) { assert.equal(f.disps[0]!.token, "USDC"); assert.equal(f.disps[0]!.qty, 12_000_000); assert.equal(f.acqs[0]!.token, "SOL"); }
  assert.deepEqual(fills.map((f) => f.acqs[0]!.qty), [240_000_000, 200_000_000, 160_000_000]);
  assert.ok(!b.events.some((e) => e.kind === "dca_withdraw" && (e.acqs.length || e.disps.length)), "withdrawal creates no CGT event");
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("output delivered to the wallet in the fill transaction is the fill's acquisition (not counted twice)", () => {
  const t0 = 1797001000, sig = "FakeFillToWallet";
  const txs = [depositFromExchange, ...fundingPair(t0, 12_000_000n),
    esc({ signature: sig, type: "dca_fill", blockTime: t0 + day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }] }),
    row({ signature: sig, type: "dca_withdraw", blockTime: t0 + day, legs: [{ symbol: "SOL", deltaRaw: 240_000_000n, gbp: 9.6 }] })];
  const b = buildEvents(txs, [lot], price);
  assert.deepEqual(b.errors, []);
  const fill = b.events.find((e) => e.kind === "dca_fill")!;
  assert.deepEqual(fill.acqs.map((a) => [a.token, a.qty]), [["SOL", 240_000_000]]);
  near(fill.disps[0]!.proceeds, 9.6);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("cancel after 2 fills: unused input and rent come back as transfers; holdings stay exact", () => {
  const t0 = 1797001000, sigC = "FakeCancel1";
  const txs = [depositFromExchange, ...fundingPair(t0, 36_000_000n),
    esc({ type: "dca_fill", blockTime: t0 + day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 240_000_000n, gbp: 9.6 }] }),
    esc({ type: "dca_fill", blockTime: t0 + 2 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 240_000_000n, gbp: 9.6 }] }),
    esc({ signature: sigC, type: "escrow_return", blockTime: t0 + 3 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: -480_000_000n, gbp: -19.2 }] }),
    row({ signature: sigC, type: "dca_withdraw", blockTime: t0 + 3 * day, legs: [{ symbol: "USDC", deltaRaw: 12_000_000n, gbp: 9.6 }, { symbol: "SOL", deltaRaw: 482_000_000n, gbp: 19.28 }] })];
  const b = buildEvents(txs, [lot], price);
  assert.deepEqual(b.errors, []);
  assert.equal(b.events.filter((e) => e.kind === "dca_fill").length, 2);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("two concurrent orders are tracked separately", () => {
  const t0 = 1797001000;
  const b = buildEvents([depositFromExchange, ...fundingPair(t0, 20_000_000n, ESC), ...fundingPair(t0 + 60, 20_000_000n, ESC2),
    esc({ type: "dca_fill", blockTime: t0 + day, legs: [{ symbol: "USDC", deltaRaw: -10_000_000n, gbp: -8 }, { symbol: "wSOL", deltaRaw: 200_000_000n, gbp: 8 }] }, ESC),
    esc({ type: "dca_fill", blockTime: t0 + day + 60, legs: [{ symbol: "USDC", deltaRaw: -10_000_000n, gbp: -8 }, { symbol: "wSOL", deltaRaw: 190_000_000n, gbp: 8 }] }, ESC2)], [lot], price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.events.filter((e) => e.kind === "dca_fill").map((e) => e.acqs[0]!.qty), [200_000_000, 190_000_000]);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("an unrecognised escrow transaction is an ERROR", () => {
  const b = buildEvents([esc({ type: "unknown", legs: [{ symbol: "USDC", deltaRaw: -1_000_000n, gbp: -0.8 }] })], [], price);
  assert.match(b.errors[0]!, /unrecognised escrow transaction/);
});

test("30-day rule: a SOL disposal is matched to a DCA fill bought within the next 30 days", () => {
  const t0 = 1797001000;
  const solLot: ManualRow = { id: "sol-lot", kind: "acquisition", ts: 1796000000, asset: "SOL", amount: "1", costGbp: 50, location: "Example Exchange" };
  const sell = row({ wallet: "FakeSpot", label: "SPOT", type: "swap", blockTime: t0, walletPaidFee: false,
    legs: [{ symbol: "SOL", deltaRaw: -200_000_000n, gbp: -8 }, { symbol: "USDC", deltaRaw: 10_000_000n, gbp: 8 }] });
  const b = buildEvents([sell, depositFromExchange, ...fundingPair(t0 + 60, 12_000_000n),
    esc({ type: "dca_fill", blockTime: t0 + 3 * day, legs: [{ symbol: "USDC", deltaRaw: -12_000_000n, gbp: -9.6 }, { symbol: "wSOL", deltaRaw: 240_000_000n, gbp: 9.6 }] })], [lot, solLot], price);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const solRow = r.rows.find((x) => x.token === "SOL" && x.qty === 200_000_000)!;
  assert.equal(solRow.rule, "30-day");
});
