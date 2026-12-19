// POL (another chain, manual entries only): acquisition, fee and cross-chain swap out as dated disposals (synthetic data).
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { poolVsHoldings } from "./pool.js";
import { buildEventJournals } from "./xero/event-journals.js";

const price = (t: string) => ({ gbp: t === "SOL" ? 40 : 0.8, source: "test" });
const ts = (iso: string) => Date.parse(iso) / 1000;
const M = (o: Partial<ManualRow>): ManualRow => ({ id: "x", kind: "acquisition", ts: ts("2026-01-10T12:00:00Z"), asset: "POL", amount: "0", costGbp: null, location: "Example Exchange", ...o });
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

const manual: ManualRow[] = [
  M({ id: "pol-buy", amount: "1000", costGbp: 100 }),                                                                   // 1000 POL for £100
  M({ id: "pol-send-fee", kind: "disposal", ts: ts("2026-01-18T13:00:00Z"), amount: "-0.5", considerationGbp: 0.05 }), // network fee on the move to Polygon
  M({ id: "pol-swap-out", kind: "swap_out", reference: "polswap", ts: ts("2026-12-18T17:50:00Z"), amount: "-900", considerationGbp: 40, location: "POL to Solana USDC" }), // cross-chain swap
  M({ id: "usdc-from-swap", kind: "swap_in", reference: "polswap", asset: "USDC", ts: ts("2026-12-18T17:50:30Z"), amount: "50", costGbp: 40, location: "POL to Solana USDC" }),
];
// the swapped USDC arrives in the Solana wallet: custody move (not a disposal)
const arrival: TxRow = { signature: "FakeArrival111111", wallet: "FakeStocksWa11et111111111111111111111111", label: "STOCKS", type: "deposit_from_exchange",
  blockTime: ts("2026-12-18T17:51:30Z"), feeLamports: 5000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 50_000_000n, gbp: 40 }] };

test("POL: buy, fee and cross-chain swap out give the right POL loss; USDC enters at the swap value; pools equal holdings", () => {
  const b = buildEvents([arrival], manual, price);
  assert.deepEqual(b.errors, []);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const swap = r.rows.find((x) => x.token === "POL" && x.qty === 900 * 1e8)!;
  near(swap.cost, 100 * 900 / 1000);                 // £90 of pooled cost
  near(swap.gain, 40 - 90);                          // £50 loss
  const pol = r.pools.find((p) => p.token === "POL")!;
  assert.equal(pol.qty, 99.5 * 1e8);                 // 1000 - 0.5 - 900 left (dust on Polygon)
  near(r.pools.find((p) => p.token === "USDC")!.cost, 40);
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
});

test("a manual disposal without recorded proceeds is an ERROR", () => {
  const b = buildEvents([], [M({ id: "pol-buy", amount: "10", costGbp: 1 }), M({ id: "bad", kind: "disposal", amount: "-1" })], price);
  assert.match(b.errors[0]!, /disposal without proceeds/);
});

test("the POL swap is ONE journal: Dr USDC at value, Cr POL at pooled cost, loss balances (no funding line)", () => {
  const b = buildEvents([arrival], manual, price);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const js = buildEventJournals(b.events, r.rows);
  const j = js.find((x) => x.eventId === "S-polswap")!;
  assert.deepEqual(j.lines.map((l) => [l.acct, l.pence]).sort(), [["GAINLOSS", 5000], ["POL_HOLD", -9000], ["USDC_HOLD", 4000]].sort());
  assert.ok(!js.some((x) => x.lines.some((l) => l.acct === "FUNDING") && x.eventId.includes("swap")), "no personal-funds line for the swapped USDC");
});

test("a swap leg without a reference is an ERROR", () => {
  const b = buildEvents([], [M({ id: "lonely", kind: "swap_out", amount: "-1", considerationGbp: 0.1 })], price);
  assert.match(b.errors[0]!, /without a reference/);
});
