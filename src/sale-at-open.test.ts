// Sale at open (accountant to confirm): when a perps open swaps the coin paid in into the position's collateral coin,
// the coin paid in is sold at that moment, for the market value of the coin received after the swap fee; the coin
// received joins the pool at that value and is disposed of at the close. And the same-day rule: a day's disposals share
// the day's result, cost by quantity and proceeds by each disposal's own proceeds. Everything here is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Acq, type Disp, matchToken } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type PriceAt, type TxRow } from "./pool/events.js";
import { poolFrom, reportMarkdown } from "./pool.js";
import { dec, inc, poolSwap, ptx, SOL_MINT, USDC_CUSTODY, USDT_CUSTODY } from "./perps-testkit.js";

const T = 1797600000, H = 3600;
const price: PriceAt = (t) => ({ gbp: t === "SOL" ? 100 : 0.8, source: "test" });
const lots: ManualRow[] = [{ id: "solLot", kind: "acquisition", ts: T - 30 * 86400, asset: "SOL", amount: "10", costGbp: 500, location: "Exchange" },
  { id: "usdcLot", kind: "acquisition", ts: T - 30 * 86400, asset: "USDC", amount: "500", costGbp: 400, location: "Exchange" }];
const fund = ptx("deposit_from_exchange", T - 29 * 86400, [["SOL", 10_000_000_000n, 1000], ["USDC", 500_000_000n, 400]], [], { perps: undefined });
const SOL = (n: number) => BigInt(Math.round(n * 1e9)), USD = (n: number) => BigInt(Math.round(n * 1e6));
const SOL_CUSTODY = `custody-${SOL_MINT}`;                          // the SOL market's own custody, as the kit names it
const JUPITER_SOL_CUSTODY = "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz";   // Jupiter's public SOL custody (a pool account)
const ev = (b: ReturnType<typeof buildEvents>, t: TxRow) => b.events.find((e) => e.signature === t.signature)!;
const main = (b: ReturnType<typeof buildEvents>, t: TxRow) => ev(b, t).disps.filter((d) => !d.id.endsWith(":fee"));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

/** A long SOL position paid for with 50 USDC, swapped into 0.4 SOL of collateral after a 0.001 SOL swap fee. */
const openUsdc = (pos: string) => ptx("perps_open", T, [["USDC", -USD(50), -40]],
  [poolSwap({ receiving: USDC_CUSTODY, dispensing: SOL_CUSTODY, amountIn: USD(50), afterFees: SOL(0.4), fee: SOL(0.001) }),
    inc({ pos, sizeAfter: 120_000_000, sizeDelta: 120_000_000, collTok: Number(SOL(0.4)), openTime: T })]);
/** A short paid in SOL: `swapped` SOL became 60 USDC of collateral (custody `coll`); `left` SOL left the wallet in all. */
const shortSol = (pos: string, left: number, swapped: number, coll = USDC_CUSTODY) => ptx("perps_open", T, [["SOL", -SOL(left), -left * 100]],
  [poolSwap({ receiving: JUPITER_SOL_CUSTODY, dispensing: coll, amountIn: SOL(swapped), afterFees: USD(60) }),
    inc({ pos, side: 2, mint: "SynOtherMarketMint", collCustody: coll, sizeAfter: 120_000_000, sizeDelta: 120_000_000, collTok: Number(USD(60)), openTime: T })]);

test("same day: two disposals share the day's cost by quantity, but each keeps its own proceeds", () => {
  const acqs: Acq[] = [{ id: "a", eventId: "ea", token: "SOL", ts: T - 86400 * 40, date: "2026-11-01", qty: 2e9, cost: 200 }];
  const disps: Disp[] = [{ id: "d1", eventId: "e1", token: "SOL", ts: T, date: "2026-12-10", qty: 1e9, proceeds: 150 },
    { id: "d2", eventId: "e2", token: "SOL", ts: T + 60, date: "2026-12-10", qty: 1e9, proceeds: 50 }];
  const r = matchToken("SOL", acqs, disps);
  const by = (id: string) => r.rows.filter((x) => x.dispId === id).reduce((s, x) => ({ p: s.p + x.proceeds, c: s.c + x.cost }), { p: 0, c: 0 });
  near(by("d1").p, 150); near(by("d2").p, 50);
  near(by("d1").c, 100); near(by("d2").c, 100);
});

test("paid in USDC, collateral SOL: the USDC is sold at the open for the SOL received after the swap fee (accountant to confirm); the close disposes of that SOL", () => {
  const o = openUsdc("PosA");
  const c = ptx("perps_close", T + H, [["SOL", SOL(0.45), 45]], [dec({ pos: "PosA", sizeAfter: 0, sizeDelta: 120_000_000, collBefore: 40_000_000, collAfter: 0, openTime: T })]);
  const b = buildEvents([fund, o, c], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(ev(b, o).disps.map((d) => [d.token, d.qty]), [["USDC", 50_000_000]]);
  near(ev(b, o).disps[0]!.proceeds, 40);                                   // 0.4 SOL at £100
  assert.deepEqual(ev(b, o).acqs.map((a) => [a.token, a.qty]), [["SOL", 400_000_000]]);
  near(ev(b, o).acqs[0]!.cost, 40);
  assert.match(ev(b, o).note, /sold at the open.*accountant to confirm/);
  assert.deepEqual(main(b, c).map((d) => [d.token, d.qty]), [["SOL", 400_000_000]]);
  assert.equal(b.perpsSalesAtOpen.length, 1);
});

test("a short paid in SOL with USDC collateral: the SOL is sold at the open for the USDC received", () => {
  const o = shortSol("PosS", 0.6, 0.6);
  const b = buildEvents([fund, o], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(ev(b, o).disps.map((d) => [d.token, d.qty]), [["SOL", 600_000_000]]);
  near(ev(b, o).disps[0]!.proceeds, 48);                                   // 60 USDC at £0.80
  assert.deepEqual(ev(b, o).acqs.map((a) => [a.token, a.qty]), [["USDC", 60_000_000]]);
});

test("SOL leaving the wallet beyond the swap, not explained by the rent of accounts the transaction created, is an ERROR and the open is held", () => {
  const o = shortSol("PosE", 0.61, 0.6);
  const b = buildEvents([fund, o], lots, price);
  assert.ok(ev(b, o).incomplete, "an open with unexplained SOL was booked");
  assert.ok(b.errors.length > 0);
});

test("collateral swapped into a coin the engine does not pool (USDT here) is held", () => {
  const o = shortSol("PosT", 0.6, 0.6, USDT_CUSTODY);
  const b = buildEvents([fund, o], lots, price);
  assert.ok(ev(b, o).incomplete, "an open into USDT collateral was booked");
});

test("the report says the sale at open is for an accountant to confirm", () => {
  const o = openUsdc("PosR");
  const c = ptx("perps_close", T + H, [["SOL", SOL(0.45), 45]], [dec({ pos: "PosR", sizeAfter: 0, sizeDelta: 120_000_000, collBefore: 40_000_000, collAfter: 0, openTime: T })]);
  const md = reportMarkdown(poolFrom([fund, o, c], lots, price)).join("\n");
  assert.match(md, /accountant to confirm/);
});

// ---- the Xero export: a sale-at-open journal waits while its trade's close is in Xero as first booked
//      (written after the code, in its own commit: not seen to fail first) ----

test("the export: an open's sale-at-open journal waits while its close is in Xero as first booked; once Xero holds the close as built, it goes through", async () => {
  const { buildEventJournals, waitingForCorrection, refForEvent } = await import("./xero/event-journals.js");
  const o = { ...openUsdc("PosW"), signature: "SynOpenWaitAAAA" };          // references come from the first 12 characters
  const c = ptx("perps_close", T + H, [["SOL", SOL(0.45), 45]], [dec({ pos: "PosW", sizeAfter: 0, sizeDelta: 120_000_000, collBefore: 40_000_000, collAfter: 0, openTime: T })],
    { signature: "SynCloseWaitBBB" });
  const p = poolFrom([fund, o, c], lots, price);
  const journals = buildEventJournals(p.events, p.rows);
  const openRef = refForEvent(p.events.find((e) => e.signature === o.signature)!), closeRef = refForEvent(p.events.find((e) => e.signature === c.signature)!);
  const codes = { SOL_HOLD: "SOLHT", USDC_HOLD: "USDCHT", POL_HOLD: "POLHT", GAINLOSS: "SOLGT", FUNDING: "850" } as never;
  const asBuilt = journals.find((j) => j.ref === closeRef)!.lines.map((l) => ({ code: (codes as Record<string, string>)[l.acct]!, pence: l.pence, option: l.option }));
  const firstBooked = asBuilt.map((l) => ({ ...l, pence: l.code === "SOLGT" ? l.pence + 100 : l.code === "SOLHT" && l.pence < 0 ? l.pence - 100 : l.pence }));
  const run = (lines: typeof asBuilt) => waitingForCorrection({ events: p.events, sales: p.perpsSalesAtOpen, closes: p.perpsCloses, journals,
    xero: [{ ref: closeRef, status: "DRAFT", narration: closeRef, lines }], codes });
  assert.deepEqual(run(firstBooked).map((w) => w.ref), [openRef]);
  assert.match(run(firstBooked)[0]!.why, /needs a correction first/);
  assert.deepEqual(run(asBuilt), []);
});
