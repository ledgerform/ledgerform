import assert from "node:assert/strict";
import { test } from "node:test";
import { type Acq, type Disp, matchToken } from "./pool/cgt.js";
import { buildEvents, type TxRow } from "./pool/events.js";
import { closeReq, dec, inc, limitOrder, ownedBy, tpsl } from "./perps-testkit.js";
/** Jupiter Perps events for a synthetic transaction (since per-position tracking, every perps transaction carries them). */
const pev = (...events: ReturnType<typeof inc>[]) => ({ perps: { events: ownedBy(W, events), errors: [] as string[] } });

const A = (date: string, qty: number, cost: number, id = `a-${date}-${qty}`): Acq => ({ id, eventId: id, token: "SOL", ts: Date.parse(`${date}T12:00:00Z`) / 1000, date, qty, cost });
const D = (date: string, qty: number, proceeds: number, id = `d-${date}-${qty}`): Disp => ({ id, eventId: id, token: "SOL", ts: Date.parse(`${date}T15:00:00Z`) / 1000, date, qty, proceeds });
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("Section 104: average cost across earlier acquisitions", () => {
  const r = matchToken("SOL", [A("2026-01-01", 10, 100), A("2026-02-01", 10, 300)], [D("2026-06-01", 5, 150)]);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0]!.rule, "s104");
  near(r.rows[0]!.cost, 100);          // 5 x (400/20)
  near(r.rows[0]!.gain, 50);
  near(r.pools[0]!.qty, 15); near(r.pools[0]!.cost, 300);
});

test("same-day rule takes priority over the pool (and over earlier/later acquisitions)", () => {
  const r = matchToken("SOL", [A("2026-01-01", 10, 100), A("2026-03-05", 4, 80)], [D("2026-03-05", 6, 150)]);
  const sd = r.rows.find((x) => x.rule === "same-day")!, pool = r.rows.find((x) => x.rule === "s104")!;
  near(sd.qty, 4); near(sd.cost, 80); near(sd.proceeds, 100);   // 4/6 of proceeds
  near(pool.qty, 2); near(pool.cost, 20); near(pool.proceeds, 50);
  near(r.pools[0]!.qty, 8); near(r.pools[0]!.cost, 80);           // same-day acquisition never enters the pool
});

test("30-day rule: re-acquisition within 30 days after is matched first; day 31 is not", () => {
  const r = matchToken("SOL", [A("2026-01-01", 10, 100), A("2026-03-10", 3, 90), A("2026-04-01", 5, 500)], [D("2026-03-01", 6, 120)]);
  const b = r.rows.find((x) => x.rule === "30-day")!, pool = r.rows.find((x) => x.rule === "s104")!;
  near(b.qty, 3); near(b.cost, 90); assert.equal(b.acqDate, "2026-03-10");
  near(pool.qty, 3); near(pool.cost, 30);                          // 3 x (100/10) from the pool as at 1 Mar
  // 1 Apr is 31 days after 1 Mar -> not matched; it goes into the pool
  near(r.pools[0]!.qty, 7 + 5); near(r.pools[0]!.cost, 70 + 500);
});

test("same-day beats 30-day for the same acquisition", () => {
  const r = matchToken("SOL", [A("2026-03-10", 4, 40)], [D("2026-03-01", 4, 60), D("2026-03-10", 4, 50)]);
  const sd = r.rows.find((x) => x.rule === "same-day")!;
  assert.equal(sd.date, "2026-03-10"); near(sd.qty, 4);
  assert.ok(!r.rows.some((x) => x.rule === "30-day"), "the 10 Mar acquisition was used by its own day");
  assert.ok(r.warnings.some((w) => /exceeds the pool/.test(w)), "1 Mar disposal had nothing to match");
});

// ---- events ----
const W = "FakeWa11et1111111111111111111111111111111";
const tx = (o: Partial<TxRow>): TxRow => ({ signature: "SIG00000000", wallet: W, label: "PERPS", type: "swap", blockTime: 1797000000, feeLamports: 5000, walletPaidFee: true, legs: [], ...o });
const price = () => ({ gbp: 100, source: "test" });

test("swap: disposal of the token given, proceeds = value received less fee; token received acquired", () => {
  const { events } = buildEvents([tx({ legs: [{ symbol: "USDC", deltaRaw: -10_000_000n, gbp: -8.00 }, { symbol: "SOL", deltaRaw: 64_995_000n, gbp: 8.00 }] })], [], price);
  const e = events[0]!;
  const usdc = e.disps.find((d) => d.token === "USDC")!;
  assert.equal(usdc.qty, 10_000_000);
  const solAcq = e.acqs.find((a) => a.token === "SOL")!;
  assert.equal(solAcq.qty, 64_995_000 + 5000);                    // gross received (fee added back)
  near(usdc.proceeds, solAcq.cost - e.disps.find((d) => d.id.endsWith(":fee"))!.proceeds);
});

test("escrow and limit orders are not disposals (only the wallet's fee is)", () => {
  const { events } = buildEvents([
    tx({ type: "perps_limit_place", legs: [{ symbol: "SOL", deltaRaw: -200_005_000n, gbp: -16.00 }], ...pev(limitOrder("PosE", "ReqE", 200_000_000)) }),
    // the cancel returns all the order held, less its own 5,000 fee (an order that does not get all its money back holds)
    tx({ type: "perps_request_cancel", blockTime: 1797001000, legs: [{ symbol: "SOL", deltaRaw: 199_995_000n, gbp: 16.00 }], ...pev(closeReq("ReqE", 200_000_000)) }),
  ], [], price);
  for (const e of events) assert.deepEqual(e.disps.map((d) => d.id.endsWith(":fee")), [true]);
  assert.equal(events.flatMap((e) => e.acqs).length, 0);
});

test("perps: collateral posted at open is disposed at close for what came back (USDC)", () => {
  const { events } = buildEvents([
    tx({ type: "perps_open", legs: [{ symbol: "SOL", deltaRaw: -200_005_000n, gbp: -16.00 }], ...pev(inc({ pos: "PosC", sizeAfter: 32_000_000, sizeDelta: 32_000_000 }), tpsl("PosC", "ReqC")) }),
    tx({ type: "perps_close", blockTime: 1797050000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 20_000_000n, gbp: 16.00 }],
      ...pev(dec({ pos: "PosC", sizeAfter: 0, sizeDelta: 32_000_000, collBefore: 16_000_000, collAfter: 0, keeper: true, request: "ReqK" })) }),
    tx({ type: "perps_request_cancel", blockTime: 1797050010, walletPaidFee: false, legs: [{ symbol: "SOL", deltaRaw: 2_000_000n, gbp: 0.16 }], ...pev(closeReq("ReqC")) }),
  ], [], price);
  const close = events[1]!;
  const d = close.disps.find((x) => !x.id.endsWith(":fee"))!;
  assert.equal(d.token, "SOL");
  assert.equal(d.qty, 200_005_000 - 5000);                        // collateral excludes the open's fee
  near(d.proceeds, 16.00 + 0.16);                                  // USDC value + rent refunded after the close
  assert.deepEqual(close.acqs.map((a) => a.token).sort(), ["SOL", "USDC"]);
});

test("perps: SOL returned inside the close first settles open TP/SL escrow (no double count)", () => {
  const { events } = buildEvents([
    tx({ type: "perps_open", legs: [{ symbol: "SOL", deltaRaw: -300_005_000n, gbp: -12 }], ...pev(inc({ pos: "PosT", sizeAfter: 30_000_000, sizeDelta: 30_000_000 })) }),
    tx({ type: "perps_tpsl", blockTime: 1797000100, legs: [{ symbol: "SOL", deltaRaw: -2_113_000n, gbp: -0.08 }], ...pev(tpsl("PosT", "ReqT")) }),
    tx({ type: "perps_close", blockTime: 1797050000, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 17_000_000n, gbp: 13 }, { symbol: "SOL", deltaRaw: 2_108_000n, gbp: 0.08 }],
      ...pev(dec({ pos: "PosT", sizeAfter: 0, sizeDelta: 30_000_000, collBefore: 15_000_000, collAfter: 0, keeper: true, request: "ReqT" }), closeReq("ReqT", 0, true)) }),
  ], [], price);
  const close = events[2]!;
  assert.deepEqual(close.acqs.map((a) => a.token), ["USDC"]);    // the SOL was the TP/SL rent coming back
  near(close.disps.find((d) => !d.id.endsWith(":fee"))!.proceeds, 13);
});
