// Valuation faults. Synthetic data only.
//  1. No false GBP 0 sales: if any part of a swap, DCA fill or perps close cannot be valued (a token we do not pool, or
//     no price), no gain or loss is booked for it, an ERROR is raised and the event is marked "incomplete: needs review".
//     A real closing value of zero (a liquidation) still counts; a token that only passes through (nets to zero) is fine.
//     No Xero journal for that event, or for any later event in the same token, until it is resolved.
//  2. No old prices: never a price more than 10 minutes from the transaction (Coinbase wider search, Kraken 60m/daily
//     candles included). None -> a missing price, and rule 1 applies. The source and minutes away are recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Classification } from "./ledger/classify.js";
import { NATIVE_SOL, USDC_MINT } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import type { Extracted } from "./ledger/extract.js";
import { candleAgeMin, MAX_PRICE_AGE_MIN, pricesAt, quoteFor } from "./ledger/prices.js";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type PriceAt, type TxRow } from "./pool/events.js";
import { dec, inc, ownedBy } from "./perps-testkit.js";
import { priceLookup, readTxs } from "./pool/read.js";
import { buildEventJournals, heldEvents, refForEvent } from "./xero/event-journals.js";

const T0 = 1798000000;
/** Jupiter Perps events for the synthetic perps transactions below (per-position tracking needs them). */
const pOpen = { perps: { events: ownedBy("W1", [inc({ pos: "PosV1", sizeAfter: 300_000_000, sizeDelta: 300_000_000, openTime: T0 - 600 })]), errors: [] as string[] } };
const pClose = { perps: { events: ownedBy("W1", [dec({ pos: "PosV1", sizeAfter: 0, sizeDelta: 300_000_000, collBefore: 150_000_000, collAfter: 0, openTime: T0 - 600 })]), errors: [] as string[] } };
const SOL_P = 150, USDC_P = 0.78;
/** Prices for SOL and USDC only (BONK is not pooled); `missing` tokens have no price at all. */
const prices = (missing: string[] = []): PriceAt => (t) => (missing.includes(t) ? null : { gbp: t === "SOL" ? SOL_P : USDC_P, source: "test" });
const tx = (sig: string, type: string, legs: [string, bigint, number | null][], o: Partial<TxRow> = {}): TxRow => ({
  signature: sig, wallet: "W1", label: "SPOT", type, blockTime: T0, feeLamports: 5000, walletPaidFee: false,
  legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })), ...o });
const isIncomplete = (r: ReturnType<typeof buildEvents>, sig: string) => {
  const ev = r.events.find((e) => e.signature === sig)!;
  assert.ok(ev, `no event for ${sig}`);
  assert.ok(ev.incomplete, `${sig} not marked incomplete`);
  assert.match(ev.note, /incomplete: needs review/);
  assert.deepEqual([ev.acqs.length, ev.disps.length], [0, 0], `${sig}: something was booked`);
  assert.ok(r.errors.some((e) => e.startsWith(sig.slice(0, 8)) && /incomplete: needs review/.test(e)), `no ERROR for ${sig}: ${r.errors.join(" | ")}`);
  return ev;
};
const gains = (r: ReturnType<typeof buildEvents>) => matchAll(r.events.flatMap((e) => e.acqs), r.events.flatMap((e) => e.disps)).rows;
// SOL in the pool to dispose of
const fund = tx("FundSol1", "deposit_from_exchange", [["SOL", 10_000_000_000n, 1500]], { blockTime: T0 - 86400 * 40 });
const lot: ManualRow = { id: "lot", kind: "acquisition", ts: T0 - 86400 * 50, asset: "SOL", amount: "10", costGbp: 1000, location: "Coinbase" };
const lotU: ManualRow = { id: "lotU", kind: "acquisition", ts: T0 - 86400 * 50, asset: "USDC", amount: "1000", costGbp: 780, location: "Coinbase" };

// ---- rule 1: no false GBP 0 sales ----

test("valuation: SOL swapped for a token we do not pool -> incomplete, ERROR, no gain or loss (not a GBP 0 sale)", () => {
  const r = buildEvents([fund, tx("SolToBonk", "swap", [["SOL", -1_000_000_000n, -150], ["BONK", 5_000_000_000n, null]], { walletPaidFee: true })], [lot], prices());
  const ev = isIncomplete(r, "SolToBonk");
  assert.match(ev.incomplete!.reason, /BONK/);
  assert.ok(!gains(r).some((g) => g.eventId === ev.id), "a gain/loss row was booked");
});

test("valuation: a token we do not pool swapped for SOL -> incomplete too (applies both ways)", () => {
  const r = buildEvents([tx("BonkToSol", "swap", [["BONK", -5_000_000_000n, null], ["SOL", 1_000_000_000n, 150]])], [], prices());
  isIncomplete(r, "BonkToSol");
});

test("valuation: SOL -> USDC with no USDC price, and USDC -> SOL with no SOL price -> incomplete", () => {
  isIncomplete(buildEvents([fund, tx("SolToUsdc", "swap", [["SOL", -1_000_000_000n, -150], ["USDC", 190_000_000n, null]])], [lot], prices(["USDC"])), "SolToUsdc");
  isIncomplete(buildEvents([tx("UsdcToSol", "swap", [["USDC", -190_000_000n, null], ["SOL", 1_000_000_000n, null]])], [lotU], prices(["SOL"])), "UsdcToSol");
});

test("valuation: the token GIVEN has no price (what was received has one) -> incomplete, not proceeds of 0", () => {
  isIncomplete(buildEvents([tx("UsdcNoPx", "swap", [["USDC", -190_000_000n, null], ["SOL", 1_000_000_000n, 150]])], [lotU], prices(["USDC"])), "UsdcNoPx");
});

test("valuation: the network fee cannot be valued (no SOL price) -> the swap is incomplete", () => {
  isIncomplete(buildEvents([tx("FeeNoPx", "swap", [["USDC", -190_000_000n, -148.2], ["SOL", 1_000_000_000n, null]], { walletPaidFee: true })], [lotU], prices(["SOL"])), "FeeNoPx");
});

test("valuation: DCA fills (wallet and escrow) that cannot be valued -> incomplete", () => {
  isIncomplete(buildEvents([tx("DcaBonk1", "dca_fill", [["USDC", -10_000_000n, -7.8], ["BONK", 9_000_000n, null]])], [lotU], prices()), "DcaBonk1");
  const esc = tx("DcaEsc01", "dca_fill", [["USDC", -10_000_000n, -7.8], ["SOL", 52_000_000n, null]], { wallet: "E1", escrowOf: "W1" });
  isIncomplete(buildEvents([esc], [lotU], prices(["SOL"])), "DcaEsc01");
});

test("valuation: perps close that receives a token we do not pool, or has no price, -> incomplete", () => {
  const open = tx("PerpOpen", "perps_open", [["SOL", -1_000_000_000n, -150]], { blockTime: T0 - 600, ...pOpen });
  assert.match(isIncomplete(buildEvents([fund, open, tx("CloseBnk", "perps_close", [["BONK", 7_000_000n, null]], pClose)], [lot], prices()), "CloseBnk").incomplete!.reason, /BONK/);
  assert.match(isIncomplete(buildEvents([fund, open, tx("CloseNoP", "perps_close", [["USDC", 120_000_000n, null]], pClose)], [lot], prices(["USDC"])), "CloseNoP").incomplete!.reason, /no GBP price.*USDC/);
  // the collateral itself cannot be valued at the close
  assert.match(isIncomplete(buildEvents([fund, open, tx("CloseNoC", "perps_close", [["USDC", 120_000_000n, 93.6]], pClose)], [lot], prices(["SOL"])), "CloseNoC").incomplete!.reason, /SOL \(collateral\)/);
});

test("valuation: a real closing value of zero (liquidation: nothing comes back) still counts as a loss", () => {
  const open = tx("PerpOpen", "perps_open", [["SOL", -1_000_000_000n, -150]], { blockTime: T0 - 600, ...pOpen });
  const r = buildEvents([fund, open, tx("Liquid01", "perps_close", [], pClose)], [lot], prices());
  const ev = r.events.find((e) => e.signature === "Liquid01")!;
  assert.equal(ev.incomplete, undefined);
  assert.deepEqual(r.errors, []);
  assert.equal(ev.disps.length, 1);
  assert.equal(ev.disps[0]!.proceeds, 0);
  const g = gains(r).filter((x) => x.eventId === ev.id);
  assert.ok(Math.abs(g.reduce((s, x) => s + x.gain, 0) + 100) < 1e-9, "1 SOL at £100 pooled cost lost");
});

test("valuation: a token that only passes through mid-swap and nets to zero (BONK) is fine: no ERROR", () => {
  const r = buildEvents([tx("ThruBonk", "swap", [["USDC", -400_000_000n, -312.00], ["BONK", 0n, null], ["SOL", 2_600_000_000n, 309.40]])], [lotU], prices());
  const ev = r.events.find((e) => e.signature === "ThruBonk")!;
  assert.equal(ev.incomplete, undefined);
  assert.deepEqual(r.errors, []);
  assert.ok(Math.abs(ev.disps[0]!.proceeds - 309.40) < 1e-9);
});

test("valuation: no Xero journal for an incomplete event, nor for any later event in the same token; older events and other tokens unaffected", () => {
  // more than 30 days before (a sale on the same day or in the 30 days before is held too: provisional.test.ts)
  const before = tx("SolBefor", "swap", [["SOL", -1_000_000_000n, -150], ["USDC", 190_000_000n, 148.2]], { blockTime: T0 - 35 * 86400 });
  const bad = tx("SolToBnk", "swap", [["SOL", -1_000_000_000n, -150], ["BONK", 5_000_000_000n, null]]);
  const laterSol = tx("SolLater", "swap", [["USDC", -190_000_000n, -148.2], ["SOL", 1_000_000_000n, 150]], { blockTime: T0 + 3600 });
  const laterUsdcOnly: ManualRow = { id: "usdc-later", kind: "acquisition", ts: T0 + 7200, asset: "USDC", amount: "50", costGbp: 39, location: "Coinbase" };
  const r = buildEvents([fund, before, bad, laterSol], [lot, lotU, laterUsdcOnly], prices());
  const journals = buildEventJournals(r.events, gains(r));
  const refs = new Set(journals.map((j) => j.ref));
  const ref = (sig: string) => refForEvent(r.events.find((e) => e.signature === sig)!);
  assert.ok(refs.has(ref("SolBefor")), "an earlier event lost its journal");
  assert.ok(!refs.has(ref("SolToBnk")), "journal for the incomplete event");
  assert.ok(!refs.has(ref("SolLater")), "journal for a later SOL event");
  assert.ok(refs.has("[SOLX-M-usdc-later]"), "a later USDC-only event was held");
  const held = heldEvents(r.events);
  assert.match(held.get(r.events.find((e) => e.signature === "SolLater")!.id)!, /SolToBnk|after an incomplete/);
});

// ---- rule 2: no old prices ----

test("prices: minutes away = distance to the far end of the candle; the limit is 10 minutes", () => {
  assert.equal(MAX_PRICE_AGE_MIN, 10);
  assert.equal(candleAgeMin("coinbase:SOL-GBP:1m@1798000000", 1798000000), 1);       // the transaction's own minute
  assert.equal(candleAgeMin("coinbase:SOL-GBP:1m@1798000900", 1798000000), 16);      // the 15-minute search
  assert.ok(candleAgeMin("kraken:SOLGBP:60m@1797998400", 1798000000)! > 10);          // any hourly candle
  assert.ok(candleAgeMin("kraken:SOLGBP:1440m@1797984000", 1798000000)! > 10);        // any daily candle
  assert.equal(candleAgeMin("derived:coinbase:SOL-USD:1m@1798000000/kraken:GBPUSD:1m@1798000300", 1798000000), 6); // worst part
  assert.equal(candleAgeMin("none", 1798000000), null);
});

function mockFetch(candles: (url: string) => unknown): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string | URL) => new Response(JSON.stringify(candles(String(u))), { status: 200 })) as typeof fetch;
  return () => { globalThis.fetch = real; };
}
const minuteNow = () => { const n = Math.floor(Date.now() / 1000) - 120; return n - (n % 60); };

test("prices: Coinbase candles 15 minutes away and Kraken 60m/daily candles are rejected -> missing price, rejection recorded", async () => {
  const m = minuteNow();
  const restore = mockFetch((u) => {
    if (u.includes("coinbase")) return [[m + 900, 1, 1, 1, 160, 1]];                       // 15 min away
    const iv = Number(/interval=(\d+)/.exec(u)![1]);
    const t = iv === 1 ? m - 1200 : m - (m % (iv * 60));                                    // 1m: 20 min away; 60m/1440m: own bucket
    return { error: [], result: { X: [[t, "1", "1", "1", "200", "1", "1", 1]], last: 0 } };
  });
  try {
    const p = await pricesAt(m);
    assert.equal(p.solGbp, null);
    assert.equal(p.usdcGbp, null);
    assert.equal(p.solUsd, null);
    assert.match(p.source, /SOL_GBP=none/);
    assert.match(p.source, /rejected/);
  } finally { restore(); }
});

test("prices: a candle within 10 minutes is used, with its source and minutes away", async () => {
  const m = minuteNow();
  const restore = mockFetch((u) => (u.includes("coinbase") ? [[m + 180, 1, 1, 1, u.includes("SOL-GBP") ? 151 : u.includes("USDC") ? 0.79 : 190, 1]] : { error: [], result: {} }));
  try {
    const p = await pricesAt(m);
    assert.equal(p.solGbp, 151);
    const q = quoteFor(p, "SOL", m)!;
    assert.equal(q.gbp, 151);
    assert.equal(q.ageMin, 4);
    assert.match(q.source, new RegExp(`coinbase:SOL-GBP:1m@${m + 180}`));
  } finally { restore(); }
});

const C: Classification = { type: "swap", counterparty: null, counterpartyLabel: null, rule: "test", programs: [], notes: "" };
const W = "SynWa11etValuationXXXXXXXXXXXXXXXXXXXXXXXX";
function storedSwap(priceCandle: number): Ledger {
  const db = new Ledger(":memory:");
  db.upsertWallet(W, "SYN", "personal");
  const x: Extracted = { signature: "StoredSw", wallet: W, slot: 1, blockTime: T0, version: "0", status: "ok", feeLamports: 5000n, feePayer: "Other",
    walletSigned: true, signers: [W], programs: [], instructionNames: [], transfers: [],
    movements: [{ mint: USDC_MINT, pre: 190_000_000n, post: 0n, delta: -190_000_000n }, { mint: NATIVE_SOL, pre: 0n, post: 1_000_000_000n, delta: 1_000_000_000n }] };
  db.saveTx(x, C);
  const ts = T0 - (T0 % 60);
  db.savePrice({ ts, solUsd: null, solGbp: 150, usdcGbp: 0.78, gbpUsd: null,
    source: `SOL_GBP=coinbase:SOL-GBP:1m@${priceCandle} USDC_GBP=coinbase:USDC-GBP:1m@${priceCandle}` });
  db.setValue("StoredSw", W, USDC_MINT, -148.2, ts);
  db.setValue("StoredSw", W, NATIVE_SOL, 150, ts);
  return db;
}

test("prices: a stored price whose candle is more than 10 minutes from the transaction is not used by the pool", () => {
  const ts = T0 - (T0 % 60);
  const fresh = readTxs(storedSwap(ts).db)[0]!;
  assert.deepEqual(fresh.legs.map((l) => l.gbp).sort(), [-148.2, 150].sort());
  assert.ok(fresh.legs.every((l) => l.gbp !== null && /min away/.test(l.priceSource ?? "")), JSON.stringify(fresh.legs, (_, v) => typeof v === "bigint" ? String(v) : v));
  const staleDb = storedSwap(ts - 1800).db;                                                 // candle 30 min before
  const stale = readTxs(staleDb)[0]!;
  assert.ok(stale.legs.every((l) => l.gbp === null), "a 30-minute-old price was used");
  assert.equal(priceLookup(staleDb)("SOL", T0), null);
  // with no usable price the swap is incomplete, not a GBP 0 sale
  isIncomplete(buildEvents([stale], [lotU], priceLookup(staleDb)), "StoredSw");
});

test("prices: the event records the price source and how many minutes away it was", () => {
  const db = storedSwap(T0 - (T0 % 60)).db;
  const r = buildEvents(readTxs(db), [lotU], priceLookup(db));
  assert.match(r.events.find((e) => e.signature === "StoredSw")!.priceSource, /coinbase:SOL-GBP:1m@\d+.*\d+(\.\d+)? min away/);
});
