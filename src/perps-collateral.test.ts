// Perps collateral in any pooled token, unmatched closes as errors, and the pooled-vs-holdings check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { poolVsHoldings } from "./pool.js";
import { closeReq, dec, inc, ownedBy, tpsl, USDC_CUSTODY } from "./perps-testkit.js";
/** Jupiter Perps events for a synthetic transaction (since per-position tracking, every perps transaction carries them). */
const pev = (...events: ReturnType<typeof inc>[]) => ({ perps: { events: ownedBy(W, events), errors: [] as string[] } });
const full = (pos: string, size = 40_000_000) => dec({ pos, sizeAfter: 0, sizeDelta: size, collBefore: size / 2, collAfter: 0 });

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

// USDC posted directly as collateral (a short with USDC collateral: no swap at the open), TP/SL rent, close paid out
// in SOL, rent refund afterwards. (A swap at the open is a sale at the open instead: sale-at-open.test.ts.)
const usdcTrade: TxRow[] = [
  depositUsdc,
  tx({ signature: "FakeOpenUsdc111", type: "perps_open", legs: [{ symbol: "USDC", deltaRaw: -20_000_000n, gbp: -15.6 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }],
    ...pev(inc({ pos: "PosU", side: 2, collCustody: USDC_CUSTODY, sizeAfter: 40_000_000, sizeDelta: 40_000_000 })) }),
  tx({ signature: "FakeTpsl1111111", type: "perps_tpsl", blockTime: 1797600100, legs: [{ symbol: "SOL", deltaRaw: -2_005_000n, gbp: -0.09 }], ...pev(tpsl("PosU", "ReqU")) }),
  tx({ signature: "FakeClose111111", type: "perps_close", blockTime: 1797602000, legs: [{ symbol: "SOL", deltaRaw: 382_995_000n, gbp: 16.85 }], ...pev(full("PosU"), closeReq("ReqU", 0, true)) }),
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
    tx({ signature: "FakeOpenSol1111", legs: [{ symbol: "SOL", deltaRaw: -300_005_000n, gbp: -13.2 }], ...pev(inc({ pos: "PosS", sizeAfter: 40_000_000, sizeDelta: 40_000_000 })) }),
    tx({ signature: "FakeCloseSol111", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 17_000_000n, gbp: 13.26 }], ...pev(full("PosS")) }),
  ], [solLot], price);
  assert.deepEqual(b.errors, []);
  const d = b.events.find((e) => e.kind === "perps_close")!.disps[0]!;
  assert.equal(d.token, "SOL");
  assert.equal(d.qty, 300_000_000);
  near(d.proceeds, 13.26);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("a second close of a position that is already closed is an ERROR, not a second disposal", () => {
  const b = buildEvents([
    depositSol,
    tx({ signature: "FakeOpenP111111", legs: [{ symbol: "SOL", deltaRaw: -400_005_000n, gbp: -16.4 }], ...pev(inc({ pos: "PosP", sizeAfter: 40_000_000, sizeDelta: 40_000_000 })) }),
    tx({ signature: "FakeCloseP11111", type: "perps_close", blockTime: 1797601000, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 200_000_000n, gbp: 8.2 }], ...pev(full("PosP")) }),
    tx({ signature: "FakeCloseP22222", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 205_000_000n, gbp: 8.41 }], ...pev(full("PosP")) }),
  ], [solLot], price);
  assert.equal(b.errors.length, 1);
  assert.match(b.errors[0]!, /FakeClos.*opened before our records \(no open seen\)/);
});

test("unmatched close (no open seen) raises an error instead of a quiet warning", () => {
  const b = buildEvents([tx({ signature: "FakeOrphan11111", type: "perps_close", walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 5_000_000n, gbp: 3.9 }], ...pev(full("PosO")) })], [], price);
  assert.equal(b.errors.length, 1);
  assert.match(b.errors[0]!, /opened before our records/);
  assert.ok(!b.warnings.some((w) => /collateral/.test(w)), "not a warning any more");
});

test("collateral withdrawal returns the token; withdrawing more than posted is an error", () => {
  const ok = buildEvents([
    depositUsdc,
    tx({ signature: "FakeOpenW111111", legs: [{ symbol: "USDC", deltaRaw: -30_000_000n, gbp: -23.4 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }], ...pev(inc({ pos: "PosW", sizeAfter: 40_000_000, sizeDelta: 40_000_000 })) }),
    tx({ signature: "FakeWithdraw111", type: "perps_collateral", blockTime: 1797600500, legs: [{ symbol: "USDC", deltaRaw: 10_000_000n, gbp: 7.8 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }],
      ...pev(dec({ pos: "PosW", sizeAfter: 40_000_000, sizeDelta: 0, collBefore: 30_000_000, collAfter: 20_000_000 })) }),
    tx({ signature: "FakeCloseW11111", type: "perps_close", blockTime: 1797602000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 21_000_000n, gbp: 16.38 }], ...pev(full("PosW")) }),
  ], [lot], price);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.events.find((e) => e.kind === "perps_close")!.disps[0]!.qty, 20_000_000);
  const bad = buildEvents([depositUsdc,
    tx({ signature: "FakeOpenW222222", walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: -5_000_000n, gbp: -3.9 }], ...pev(inc({ pos: "PosV", sizeAfter: 40_000_000, sizeDelta: 40_000_000 })) }),
    tx({ signature: "FakeWithdraw222", type: "perps_collateral", blockTime: 1797600500, legs: [{ symbol: "USDC", deltaRaw: 10_000_000n, gbp: 7.8 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }],
      ...pev(dec({ pos: "PosV", sizeAfter: 40_000_000, sizeDelta: 0, collBefore: 30_000_000, collAfter: 20_000_000 })) })], [lot], price);
  assert.match(bad.errors[0]!, /incomplete: needs review - collateral withdrawal of 10 USDC exceeds the 5 USDC posted/);   // held, not just printed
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

test("a rent refund after a USDC-collateral close is added to that close's proceeds, spread by value across its coins (not by quantity)", () => {
  // the TP/SL is placed inside the open, so its 0.002 SOL rent is the trade's (posted beside the USDC); it is not
  // executed at the close, and its refund afterwards belongs to that trade's close (orders placed on their own keep
  // their own money: perps-orders.test.ts)
  const b = buildEvents([depositUsdc, depositSol,
    tx({ signature: "FakeOpenUsdc222", type: "perps_open", legs: [{ symbol: "USDC", deltaRaw: -20_000_000n, gbp: -15.6 }, { symbol: "SOL", deltaRaw: -2_005_000n, gbp: -0.09 }],
      ...pev(inc({ pos: "PosU2", side: 2, collCustody: USDC_CUSTODY, sizeAfter: 40_000_000, sizeDelta: 40_000_000 }), tpsl("PosU2", "ReqU2")) }),
    tx({ signature: "FakeClose222222", type: "perps_close", blockTime: 1797602000, legs: [{ symbol: "SOL", deltaRaw: 382_995_000n, gbp: 16.85 }], ...pev(full("PosU2")) }),
    tx({ signature: "FakeRefund22222", type: "perps_request_cancel", blockTime: 1797602010, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 2_000_000n, gbp: 0.09 }], ...pev(closeReq("ReqU2")) }),
  ], [lot, solLot], price);
  assert.deepEqual(b.errors, []);
  const close = b.events.find((e) => e.signature === "FakeClose222222")!;
  const fee = close.disps.find((d) => d.id.endsWith(":fee"))!, main = close.disps.filter((d) => !d.id.endsWith(":fee"));
  const pClose = 16.85 / 0.382995;                                       // unit price from the close's own SOL leg
  near(fee.proceeds, 5000 / 1e9 * pClose, 1e-12);                         // the fee disposal keeps its own value only
  near(main.reduce((s, d) => s + d.proceeds, 0), 383_000_000 / 1e9 * pClose - fee.proceeds + 0.09, 1e-9);   // + the refund
  const usdc = main.find((d) => d.token === "USDC")!, sol = main.find((d) => d.token === "SOL")!;
  near(usdc.proceeds / sol.proceeds, (20 * 0.78) / (0.002 * pClose), 1e-9); // by value, not 20 USDC vs 0.002 SOL
});
