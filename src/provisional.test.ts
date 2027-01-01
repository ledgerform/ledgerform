// Incomplete events, second round. Synthetic data only.
//  1. Earlier events are held too: a disposal of the same token on the same UK day as an incomplete event, or in the
//     30 days before it (the same-day and 30-day rules can match it to that event), as well as everything later.
//  2. While anything is incomplete, every affected total is PROVISIONAL, with the reason: CGT report, CSV, P&L by
//     wallet, Xero summary. The CSV lists the incomplete events.
//  3. A journal already in Xero whose event becomes held is listed "IN XERO, NOW HELD: needs review"; never changed.
//  4. Missing prices are retried on every run; a failed connection is recorded apart from "no price exists".
//  5. Manual exchange fees and network fees that cannot be valued: ERROR + incomplete. POL is never priced from the
//     USDC price: a recorded GBP value is asked for.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Classification } from "./ledger/classify.js";
import { NATIVE_SOL, USDC_MINT } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import type { Extracted } from "./ledger/extract.js";
import { PRICE_FETCH, type PriceRow, pricesAt, priceStatus } from "./ledger/prices.js";
import { valueMovements } from "./ledger/valuation.js";
import { poolFrom, renderReport } from "./pool.js";
import { type ManualRow, type PriceAt, type TxRow, ukDate } from "./pool/events.js";
import { heldEvents } from "./pool/held.js";
import { priceLookup } from "./pool/read.js";
import { buildEventJournals, refForEvent, xeroHeld } from "./xero/event-journals.js";

const DAY = 86400;
const T0 = Date.parse("2026-11-10T09:00:00Z") / 1000;            // 09:00 UK (GMT)
const prices = (missing: string[] = []): PriceAt => (t) => (missing.includes(t) ? null : { gbp: t === "SOL" ? 150 : t === "USDC" ? 0.78 : 999, source: "test" });
const tx = (sig: string, type: string, ts: number, legs: [string, bigint, number | null][], o: Partial<TxRow> = {}): TxRow => ({
  signature: sig, wallet: "W1", label: "SPOT", type, blockTime: ts, feeLamports: 5000, walletPaidFee: false,
  legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })), ...o });
const lotSol: ManualRow = { id: "lotSol", kind: "acquisition", ts: T0 - 90 * DAY, asset: "SOL", amount: "10", costGbp: 1000, location: "Coinbase" };
const lotUsdc: ManualRow = { id: "lotUsdc", kind: "acquisition", ts: T0 - 90 * DAY, asset: "USDC", amount: "1000", costGbp: 780, location: "Coinbase" };
const sale = (sig: string, ts: number) => tx(sig, "swap", ts, [["SOL", -1_000_000_000n, -150], ["USDC", 190_000_000n, 148.2]]);
/** an incomplete PURCHASE of SOL: BONK (not pooled) given for SOL */
const badBuy = (sig: string, ts: number) => tx(sig, "swap", ts, [["BONK", -5_000_000_000n, null], ["SOL", 1_000_000_000n, 150]]);
const evId = (r: ReturnType<typeof poolFrom>, sig: string) => r.events.find((e) => e.signature === sig)!.id;

// ---- 1. hold earlier events too ----

test("held: a sale on day 1, then an incomplete purchase on day 5 -> the day-1 sale is held (30-day rule)", () => {
  const r = poolFrom([sale("SaleDay1", T0), badBuy("BadBuyD5", T0 + 4 * DAY)], [lotSol, lotUsdc], prices());
  const held = heldEvents(r.events);
  assert.ok(held.has(evId(r, "BadBuyD5")));
  assert.match(held.get(evId(r, "SaleDay1")) ?? "", /30 days before an incomplete event in SOL \(BadBuyD5\)/);
  const refs = new Set(buildEventJournals(r.events, r.rows).map((j) => j.ref));
  assert.ok(!refs.has(refForEvent(r.events.find((e) => e.signature === "SaleDay1")!)), "the day-1 sale still got a journal");
});

test("held: a sale at 09:00, then an incomplete purchase at 15:00 the same day -> the 09:00 sale is held (same-day rule)", () => {
  const r = poolFrom([sale("Sale0900", T0), badBuy("Bad1500x", T0 + 6 * 3600)], [lotSol, lotUsdc], prices());
  assert.equal(ukDate(T0), ukDate(T0 + 6 * 3600));
  assert.match(heldEvents(r.events).get(evId(r, "Sale0900")) ?? "", /same UK day as an incomplete event in SOL \(Bad1500x\)/);
});

test("held: not held - a sale 31 days before, a sale of another token in the window, an acquisition-only event before", () => {
  const usdcFee: ManualRow = { id: "usdc-fee", kind: "other", ts: T0 + 2 * DAY, asset: "USDC", amount: "-0.1", costGbp: null, location: "Coinbase" };
  const r = poolFrom([sale("Sale31dB", T0 - 27 * DAY), tx("UsdcOnly", "deposit_from_exchange", T0, [["USDC", 5_000_000n, 3.9]]), badBuy("BadBuyLt", T0 + 4 * DAY)],
    [lotSol, lotUsdc, usdcFee], prices());
  const held = heldEvents(r.events);
  assert.ok(!held.has(evId(r, "Sale31dB")), "a sale 31 days before was held");
  assert.ok(!held.has(evId(r, "UsdcOnly")));
  assert.ok(!held.has("M-usdc-fee"), "a USDC-only disposal in the window of a SOL/BONK incomplete event was held");
});

// ---- 2. PROVISIONAL totals ----

test("provisional: report totals, pools, P&L by wallet and CSV say PROVISIONAL and why; the CSV lists incomplete events", () => {
  const other = { ...sale("OtherWal", T0 - 60 * DAY), wallet: "W2", label: "DCA" };
  const r = poolFrom([other, sale("SaleDay1", T0), badBuy("BadBuyD5", T0 + 4 * DAY)], [lotSol, lotUsdc], prices());
  assert.match(r.provisional ?? "", /1 incomplete event.*BadBuyD5/);
  const { md, csv } = renderReport(r, "2026-11-20T00:00");
  assert.match(md, /^Totals \(PROVISIONAL: .*BadBuyD5.*\)/m);
  assert.match(md, /^- SPOT: crypto realised £-?[\d.]+ PROVISIONAL \(/m);
  assert.match(md, /^- DCA: crypto realised £-?[\d.]+$/m, "an unaffected wallet was marked provisional");
  assert.match(md, /\| SOL \| [\d.]+ \| [\d.]+ \| [\d.-]+ \| PROVISIONAL/);
  const lines = csv.trim().split("\n").filter((l) => !l.startsWith("# "));   // the individuals-only notice comes first
  assert.match(lines[0]!, /,status$/);
  assert.ok(lines.some((l) => l.includes("SaleDay1") && /,PROVISIONAL: [^,]*$/.test(l)), "affected CSV row not marked");
  assert.ok(lines.some((l) => l.includes("OtherWal") && l.endsWith(",final")), "unaffected CSV row not final");
  assert.ok(lines.some((l) => l.includes("BadBuyD5") && /incomplete: needs review/.test(l)), "incomplete event missing from the CSV");
});

test("provisional: with nothing incomplete there is no PROVISIONAL anywhere", () => {
  const r = poolFrom([sale("SaleDay1", T0)], [lotSol, lotUsdc], prices());
  assert.equal(r.provisional, null);
  const { md, csv } = renderReport(r, "2026-11-20T00:00");
  assert.ok(!/PROVISIONAL/.test(md + csv));
});

// ---- 3. a journal already in Xero that becomes held ----

test("xero: a held event whose journal is already in Xero is listed IN XERO, NOW HELD: needs review, and gets no new or changed journal", () => {
  const r = poolFrom([sale("SaleDay1", T0), badBuy("BadBuyD5", T0 + 4 * DAY)], [lotSol, lotUsdc], prices());
  const inXero = refForEvent(r.events.find((e) => e.signature === "SaleDay1")!);
  const list = xeroHeld(r.events, new Set([inXero]));
  const row = list.find((h) => h.ref === inXero)!;
  assert.ok(row, "the held journal in Xero is not listed");
  assert.equal(row.status, "IN XERO, NOW HELD: needs review");
  assert.equal(list.find((h) => h.eventId === evId(r, "BadBuyD5"))!.status, "HELD");
  assert.ok(!buildEventJournals(r.events, r.rows).some((j) => j.ref === inXero), "a held journal is in the build (it would be diffed or corrected)");
});

// ---- 4. retry missing prices; unreachable vs no price ----

const C: Classification = { type: "swap", counterparty: null, counterpartyLabel: null, rule: "test", programs: [], notes: "" };
const W = "SynWa11etProvisionalXXXXXXXXXXXXXXXXXXXXXX";
function ledgerWithSwap(): Ledger {
  const db = new Ledger(":memory:");
  db.upsertWallet(W, "SYN", "personal");
  db.saveTx({ signature: "RetrySw1", wallet: W, slot: 1, blockTime: T0, version: "0", status: "ok", feeLamports: 5000n, feePayer: "Other",
    walletSigned: true, signers: [W], programs: [], instructionNames: [], transfers: [],
    movements: [{ mint: USDC_MINT, pre: 190_000_000n, post: 0n, delta: -190_000_000n }, { mint: NATIVE_SOL, pre: 0n, post: 1_000_000_000n, delta: 1_000_000_000n }] } as Extracted, C);
  return db;
}
const m0 = T0 - (T0 % 60);
const row = (source: string, sol: number | null, usdc: number | null): PriceRow => ({ ts: m0, solUsd: null, solGbp: sol, usdcGbp: usdc, gbpUsd: null, source });

test("prices: missing prices are retried on every run, and a failed connection is recorded apart from no price", async () => {
  const db = ledgerWithSwap();
  const down = row("SOL_GBP=none(unreachable:coinbase SOL-GBP fetch failed) USDC_GBP=none(unreachable:coinbase USDC-GBP fetch failed)", null, null);
  let calls = 0;
  const r1 = await valueMovements(db, async () => { calls++; return down; });
  assert.deepEqual([r1.valued, r1.unreachable, r1.noPrice], [0, 2, 0]);
  // next run: the stored failure is not reused; the price is fetched again and now exists nowhere within 10 minutes
  const none = row("SOL_GBP=none(no candle within 10 min) USDC_GBP=none(no candle within 10 min)", null, null);
  const r2 = await valueMovements(db, async () => { calls++; return none; });
  assert.deepEqual([r2.valued, r2.unreachable, r2.noPrice], [0, 0, 2]);
  // and the run after that finds it
  const ok = row(`SOL_GBP=coinbase:SOL-GBP:1m@${m0} USDC_GBP=coinbase:USDC-GBP:1m@${m0}`, 150, 0.78);
  const r3 = await valueMovements(db, async () => { calls++; return ok; });
  assert.deepEqual([r3.valued, r3.unreachable, r3.noPrice], [2, 0, 0]);
  assert.equal(calls, 3, "one fetch per run for the shared minute");
  const r4 = await valueMovements(db, async () => { throw new Error("must not fetch: nothing is missing"); });
  assert.deepEqual([r4.valued, r4.unreachable, r4.noPrice], [0, 0, 0]);
  assert.equal(priceStatus(down, "SOL"), "unreachable");
  assert.equal(priceStatus(none, "SOL"), "no price");
  assert.equal(priceStatus(ok, "SOL"), "ok");
});

test("prices: pricesAt records a failed connection as unreachable, not as no price", async () => {
  const saved = { ...PRICE_FETCH };
  Object.assign(PRICE_FETCH, { gapMs: 0, retryMs: 1 });
  const real = globalThis.fetch;
  globalThis.fetch = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  try {
    const m = Math.floor(Date.now() / 1000) - 120;
    const p = await pricesAt(m);
    assert.equal(p.solGbp, null);
    assert.equal(priceStatus(p, "SOL"), "unreachable");
    assert.equal(priceStatus(p, "USDC"), "unreachable");
    assert.match(p.source, /SOL_GBP=none\(unreachable/);
  } finally { globalThis.fetch = real; Object.assign(PRICE_FETCH, saved); }
});

// ---- 5. manual exchange fees, network fees, POL ----

test("fees: a manual exchange fee that cannot be valued is an ERROR and incomplete (not a warning)", () => {
  const fee: ManualRow = { id: "cb-fee", kind: "other", ts: T0, asset: "USDC", amount: "-0.11", costGbp: null, location: "Coinbase" };
  const r = poolFrom([], [lotUsdc, fee], prices(["USDC"]));
  const ev = r.events.find((e) => e.id === "M-cb-fee")!;
  assert.ok(ev?.incomplete, "fee not marked incomplete");
  assert.match(ev.note, /incomplete: needs review/);
  assert.ok(r.errors.some((e) => /cb-fee.*incomplete: needs review/.test(e)), r.errors.join(" | "));
  assert.ok(!r.warnings.some((w) => /cb-fee/.test(w)));
});

test("fees: a network fee that cannot be valued (any transaction type) is an ERROR and incomplete", () => {
  const r = poolFrom([tx("XferNoPx", "internal_transfer", T0, [["SOL", -1_005_000n, null]], { walletPaidFee: true })], [lotSol], prices(["SOL"]));
  const ev = r.events.find((e) => e.signature === "XferNoPx")!;
  assert.ok(ev.incomplete, "network fee without a price not incomplete");
  assert.ok(r.errors.some((e) => /XferNoPx.*incomplete: needs review.*network fee/.test(e)), r.errors.join(" | "));
  assert.ok(!r.warnings.some((w) => /XferNoP/.test(w)));
});

test("POL: never priced from the USDC price; an unrecorded POL fee asks for a recorded GBP value", () => {
  const polLot: ManualRow = { id: "pol-lot", kind: "acquisition", ts: T0 - DAY, asset: "POL", amount: "10", costGbp: 1.2, location: "Coinbase" };
  const polFee: ManualRow = { id: "pol-fee", kind: "other", ts: T0, asset: "POL", amount: "-0.01", costGbp: null, location: "Coinbase" };
  const r = poolFrom([], [polLot, polFee], prices());              // a price function that would answer for any token
  const ev = r.events.find((e) => e.id === "M-pol-fee")!;
  assert.ok(ev.incomplete);
  assert.match(ev.incomplete!.reason, /record.*GBP value/i);
  assert.deepEqual(ev.disps, []);
  // the stored-price lookup never answers for POL (it used to fall through to the USDC price)
  const db = new Ledger(":memory:");
  db.savePrice({ ts: m0, solUsd: null, solGbp: 150, usdcGbp: 0.78, gbpUsd: null, source: `SOL_GBP=coinbase:SOL-GBP:1m@${m0} USDC_GBP=coinbase:USDC-GBP:1m@${m0}` });
  assert.equal(priceLookup(db.db)("POL", T0), null);
  // a POL fee WITH a recorded value is fine
  const ok = poolFrom([], [polLot, { ...polFee, kind: "disposal", considerationGbp: 0.0012 }], prices());
  assert.deepEqual(ok.errors, []);
});
