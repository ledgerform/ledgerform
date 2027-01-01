// Perps collateral in any pooled token, unmatched closes as errors, and the pooled-vs-holdings check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { poolVsHoldings } from "./pool.js";

const W = "FakePerpsWa11et11111111111111111111111111";
const price = (t: string) => ({ gbp: t === "SOL" ? 44 : 0.78, source: "test" });
const lot: ManualRow = { id: "usdc-lot", kind: "acquisition", ts: 1796000000, asset: "USDC", amount: "100", costGbp: 78, location: "Example Exchange" };
const solLot: ManualRow = { id: "sol-lot", kind: "acquisition", ts: 1796000000, asset: "SOL", amount: "1", costGbp: 45, location: "Example Exchange" };
const tx = (o: Partial<TxRow>): TxRow => ({ signature: "FakeSig11111111", wallet: W, label: "PERPS", type: "perps_open", blockTime: 1797600000,
  feeLamports: 5000, walletPaidFee: true, legs: [], ...o });
// the exchange lot reaches the wallet first (custody move, not a disposal)
const depositUsdc = tx({ signature: "FakeDepUsdc1111", type: "deposit_from_exchange", blockTime: 1796000100, walletPaidFee: false,
  legs: [{ symbol: "USDC", deltaRaw: 100_000_000n, gbp: 78 }] });
const depositSol = tx({ signature: "FakeDepSol11111", type: "deposit_from_exchange", blockTime: 1796000100, walletPaidFee: false,
  legs: [{ symbol: "SOL", deltaRaw: 1_000_000_000n, gbp: 44 }] });
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// USDC posted as collateral (pre-swap open), TP/SL rent, close paid out in SOL, rent refund afterwards
const usdcTrade: TxRow[] = [
  depositUsdc,
  tx({ signature: "FakeOpenUsdc111", type: "perps_open", legs: [{ symbol: "USDC", deltaRaw: -20_000_000n, gbp: -15.6 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }] }),
  tx({ signature: "FakeTpsl1111111", type: "perps_tpsl", blockTime: 1797600100, legs: [{ symbol: "SOL", deltaRaw: -2_005_000n, gbp: -0.09 }] }),
  tx({ signature: "FakeClose111111", type: "perps_close", blockTime: 1797602000, legs: [{ symbol: "SOL", deltaRaw: 382_995_000n, gbp: 16.85 }] }),
];

test("USDC collateral: posted at open, disposed at close for the SOL received; no errors; pool equals holdings", () => {
  const b = buildEvents(usdcTrade, [lot], price);
  assert.deepEqual(b.errors, []);
  const close = b.events.find((e) => e.kind === "perps_close")!;
  const d = close.disps.find((x) => !x.id.endsWith(":fee"))!;
  assert.equal(d.token, "USDC");
  assert.equal(d.qty, 20_000_000);
  assert.deepEqual(close.acqs.map((a) => a.token), ["SOL"]);
  assert.equal(close.acqs[0]!.qty, 382_995_000 + 5000 - 2_000_000);   // gross SOL in, less the TP/SL rent coming back
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const usdcRow = r.rows.find((x) => x.token === "USDC")!;
  near(usdcRow.cost, 78 * 0.2, 1e-6);                                  // 20 of 100 USDC at £0.78
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("SOL collateral behaviour unchanged: disposed as SOL, proceeds = value received", () => {
  const b = buildEvents([
    depositSol,
    tx({ signature: "FakeOpenSol1111", legs: [{ symbol: "SOL", deltaRaw: -300_005_000n, gbp: -13.2 }] }),
    tx({ signature: "FakeCloseSol111", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 17_000_000n, gbp: 13.26 }] }),
  ], [solLot], price);
  assert.deepEqual(b.errors, []);
  const d = b.events.find((e) => e.kind === "perps_close")!.disps[0]!;
  assert.equal(d.token, "SOL");
  assert.equal(d.qty, 300_000_000);
  near(d.proceeds, 13.26);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("partial-close pattern: the first close disposes all collateral, a second close with none left is an ERROR", () => {
  const b = buildEvents([
    depositSol,
    tx({ signature: "FakeOpenP111111", legs: [{ symbol: "SOL", deltaRaw: -400_005_000n, gbp: -16.4 }] }),
    tx({ signature: "FakeCloseP11111", type: "perps_close", blockTime: 1797601000, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 200_000_000n, gbp: 8.2 }] }),
    tx({ signature: "FakeCloseP22222", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 205_000_000n, gbp: 8.41 }] }),
  ], [solLot], price);
  assert.equal(b.errors.length, 1);
  assert.match(b.errors[0]!, /FakeClos.*no matched collateral/);
});

test("unmatched close (no open seen) raises an error instead of a quiet warning", () => {
  const b = buildEvents([tx({ signature: "FakeOrphan11111", type: "perps_close", walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 5_000_000n, gbp: 3.9 }] })], [], price);
  assert.equal(b.errors.length, 1);
  assert.match(b.errors[0]!, /no matched collateral/);
  assert.ok(!b.warnings.some((w) => /collateral/.test(w)), "not a warning any more");
});

test("collateral withdrawal returns the token; withdrawing more than posted is an error", () => {
  const ok = buildEvents([
    depositUsdc,
    tx({ signature: "FakeOpenW111111", legs: [{ symbol: "USDC", deltaRaw: -30_000_000n, gbp: -23.4 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }] }),
    tx({ signature: "FakeWithdraw111", type: "perps_collateral", blockTime: 1797600500, legs: [{ symbol: "USDC", deltaRaw: 10_000_000n, gbp: 7.8 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }] }),
    tx({ signature: "FakeCloseW11111", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 21_000_000n, gbp: 16.38 }] }),
  ], [lot], price);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.events.find((e) => e.kind === "perps_close")!.disps[0]!.qty, 20_000_000);
  const bad = buildEvents([tx({ signature: "FakeWithdraw222", type: "perps_collateral", legs: [{ symbol: "USDC", deltaRaw: 10_000_000n, gbp: 7.8 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }] })], [], price);
  assert.match(bad.errors[0]!, /exceeds posted/);
});

test("a token the engine does not pool is an error, not silently ignored", () => {
  const b = buildEvents([tx({ signature: "FakeJup11111111", type: "swap", legs: [{ symbol: "JUP", deltaRaw: 1_000_000n, gbp: 1 }, { symbol: "USDC", deltaRaw: -1_000_000n, gbp: -0.78 }] })], [lot], price);
  // the ERROR is the held event's own (the swap is held, not only reported)
  assert.ok(b.errors.some((e) => /swap incomplete: needs review - JUP moved but is not pooled/.test(e)), b.errors.join(" | "));
});

test("pool-vs-holdings check flags a mismatch beyond dust and passes within dust", () => {
  const h = new Map([["SOL", 1_000_000_000], ["USDC", 500_000_000]] as const);
  const res = poolVsHoldings([{ token: "SOL", qty: 1_000_000_005 }, { token: "USDC", qty: 520_000_000 }], h as never);
  assert.equal(res.find((c) => c.token === "SOL")!.ok, true);          // 5 lamports = dust
  const u = res.find((c) => c.token === "USDC")!;
  assert.equal(u.ok, false);
  assert.equal(u.diff, 20_000_000);                                      // e.g. collateral that was never disposed of
});

test("a rent refund after a USDC-collateral close is added to the USDC disposal's proceeds, not split by mixed units", () => {
  const b = buildEvents([...usdcTrade,
    tx({ signature: "FakeRefund11111", type: "perps_request_cancel", blockTime: 1797602010, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 2_000_000n, gbp: 0.09 }] }),
  ], [lot], price);
  const close = b.events.find((e) => e.kind === "perps_close")!;
  const usdc = close.disps.find((d) => d.token === "USDC")!, fee = close.disps.find((d) => d.id.endsWith(":fee"))!;
  const pClose = 16.85 / 0.382995;                                       // unit price from the close's own SOL leg
  near(fee.proceeds, 5000 / 1e9 * pClose, 1e-12);                         // the fee disposal keeps its own value only
  near(usdc.proceeds, (382_995_000 + 5000 - 2_000_000) / 1e9 * pClose - fee.proceeds + 0.09, 1e-9);   // + the refund
  assert.deepEqual(b.errors, []);
});
