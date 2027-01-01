// Final round. Synthetic data only.
//  1. --commit --adjust refuses while anything is held, incomplete or IN XERO, NOW HELD; it never reverses an existing
//     SOLX-ADJ correction; the dry run never says "none changed" while a net correction is shown.
//  2. A price retry never replaces a stored price that is still valid, and never blanks one out: it only fills gaps.
//  3. Price retries are limited to 5 minutes per run in total; the rest is recorded "not tried: time limit"; the short
//     summary shows how many prices are missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Classification } from "./ledger/classify.js";
import { NATIVE_SOL, USDC_MINT } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import type { Extracted } from "./ledger/extract.js";
import { type PriceRow, priceStatus } from "./ledger/prices.js";
import { PRICE_RETRY_BUDGET_MS, valuationLine, valueMovements } from "./ledger/valuation.js";
import { poolFrom } from "./pool.js";
import type { ManualRow, PriceAt, TxRow } from "./pool/events.js";
import { type Acct, buildEventJournals, type DemoLine, diffJournal, type EvJournal, planXero, refForEvent, xeroHeld } from "./xero/event-journals.js";

const DAY = 86400;
const T0 = Date.parse("2026-11-10T09:00:00Z") / 1000;
const prices: PriceAt = (t) => ({ gbp: t === "SOL" ? 150 : 0.78, source: "test" });
const tx = (sig: string, type: string, ts: number, legs: [string, bigint, number | null][]): TxRow => ({
  signature: sig, wallet: "W1", label: "SPOT", type, blockTime: ts, feeLamports: 5000, walletPaidFee: false,
  legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })) });
const lots: ManualRow[] = [
  { id: "lotSol", kind: "acquisition", ts: T0 - 90 * DAY, asset: "SOL", amount: "10", costGbp: 1000, location: "Coinbase" },
  { id: "lotUsdc", kind: "acquisition", ts: T0 - 90 * DAY, asset: "USDC", amount: "1000", costGbp: 780, location: "Coinbase" }];
const sale = tx("SaleS001", "swap", T0, [["SOL", -1_000_000_000n, -150], ["USDC", 190_000_000n, 148.2]]);
const badBuy = tx("BadBuy01", "swap", T0 + 6 * 3600, [["BONK", -5_000_000_000n, null], ["SOL", 1_000_000_000n, 150]]);
const CODES: Record<Acct, string> = { SOL_HOLD: "SOLHT", USDC_HOLD: "USDCHT", POL_HOLD: "POLHT", BTC_HOLD: "BTCHT", ETH_HOLD: "ETHHT", USDT_HOLD: "USDTHT", GAINLOSS: "SOLGT", FUNDING: "SUSP" };
const asDemo = (j: EvJournal, shiftPence = 0): DemoLine[] => j.lines.map((l, i) => ({ code: CODES[l.acct], pence: l.pence + (i === 0 ? shiftPence : i === j.lines.length - 1 ? -shiftPence : 0), option: l.option }));

/** Xero as it stands: every journal of the clean build is there, the sale was posted 50p off and an ADJ corrected it. */
function xeroState() {
  const clean = poolFrom([sale], lots, prices);
  const cleanJ = buildEventJournals(clean.events, clean.rows);
  const saleJ = cleanJ.find((j) => j.ref === refForEvent(clean.events.find((e) => e.signature === "SaleS001")!))!;
  const demo = new Map<string, DemoLine[]>(cleanJ.map((j) => [j.ref, j === saleJ ? asDemo(j, 50) : asDemo(j)]));
  const diff = diffJournal(saleJ, demo.get(saleJ.ref)!, CODES);
  assert.ok(diff.length, "setup: the sale should differ");
  const adjLines: DemoLine[] = diff.map((d) => ({ code: CODES[d.acct], pence: d.want - d.have, option: d.option }));
  const adj = { ref: "[SOLX-ADJ-20261111]", narration: `[SOLX-ADJ-20261111] Correction of ${saleJ.ref}: amounts changed after posting. UK pooling test, TEST ORG ONLY.`, lines: adjLines };
  return { demo, adj, saleRef: saleJ.ref };
}
function plan(txs: TxRow[], adjust: boolean) {
  const { demo, adj, saleRef } = xeroState();
  const r = poolFrom(txs, lots, prices);
  const journals = buildEventJournals(r.events, r.rows);
  const existingRefs = new Set([...demo.keys(), adj.ref]);
  const changed = journals.filter((j) => demo.has(j.ref)).map((j) => ({ ref: j.ref, rows: diffJournal(j, demo.get(j.ref)!, CODES) })).filter((c) => c.rows.length);
  const p = planXero({ journals, existingRefs, changed, adj: [adj], held: xeroHeld(r.events, existingRefs), codes: CODES, adjust, today: "2026-11-28", reason: "test" });
  return { p, saleRef };
}

// ---- 1. --commit --adjust and the changed check ----

test("adjust: with nothing held, the sale corrected by an existing SOLX-ADJ is covered: nothing to create, no correction", () => {
  const { p } = plan([sale], true);
  assert.equal(p.refusal, null);
  assert.deepEqual(p.todo, []);
  assert.equal(p.correction, null);
  assert.equal(p.remaining.size, 0);
  assert.match(p.line, /1 journal\(s\) differ; net covered by \[SOLX-ADJ-20261111\]/);
});

test("adjust: a journal corrected by an existing SOLX-ADJ becomes held -> dry run and --commit --adjust create nothing", () => {
  for (const adjust of [false, true]) {
    const { p, saleRef } = plan([sale, badBuy], adjust);
    assert.deepEqual(p.todo, [], `adjust=${adjust}: something would be created`);
    assert.equal(p.correction, null, `adjust=${adjust}: a correction (reversing the ADJ) would be created`);
    assert.equal(p.remaining.size, 0, "the ADJ of a held journal is counted as a net correction needed");
    assert.ok(!/none changed|Changed check: none/i.test(p.line), `line says none changed: ${p.line}`);
    assert.match(p.line, new RegExp(`IN XERO, NOW HELD.*${saleRef.replace(/[[\]]/g, "\\$&")}`));
    assert.match(p.line, /\[SOLX-ADJ-20261111\] parked/);
    if (adjust) assert.match(p.refusal ?? "", /REFUSED: --adjust .*held.*IN XERO, NOW HELD.*nothing written/i);
  }
});

test("adjust: never reverses an existing SOLX-ADJ, even with nothing held (an ADJ larger than what now differs)", () => {
  const { demo, adj } = xeroState();
  const r = poolFrom([sale], lots, prices);
  const journals = buildEventJournals(r.events, r.rows);
  const existingRefs = new Set([...demo.keys(), adj.ref]);
  // Xero now holds the sale exactly as built (fixed by hand), but the ADJ is still there: undoing it would reverse it
  const changed: { ref: string; rows: ReturnType<typeof diffJournal> }[] = [];
  const p = planXero({ journals, existingRefs, changed, adj: [adj], held: [], codes: CODES, adjust: true, today: "2026-11-28", reason: "test" });
  assert.equal(p.correction, null);
  assert.deepEqual(p.todo, []);
  assert.match(p.refusal ?? "", /REFUSED: --adjust .*would reverse .*\[SOLX-ADJ-20261111\]/);
  assert.ok(!/none/i.test(p.line), `line says none while a net correction exists: ${p.line}`);
  assert.match(p.line, /needs review/);
});

test("adjust: an incomplete event alone (no journal in Xero held) also blocks --adjust", () => {
  const p = planXero({ journals: [], existingRefs: new Set(), changed: [], adj: [], codes: CODES, adjust: true, today: "2026-11-28", reason: "x",
    held: [{ ref: "[SOLX-Incompl]", eventId: "T-Incompl", why: "incomplete: needs review - BONK not pooled", status: "HELD" }] });
  assert.match(p.refusal ?? "", /REFUSED: --adjust .*1 event\(s\) held \(1 incomplete/);
  assert.equal(p.correction, null);
});

// ---- 2 and 3. price retries ----

const C: Classification = { type: "swap", counterparty: null, counterpartyLabel: null, rule: "test", programs: [], notes: "" };
const W = "SynWa11etAdjustRetryXXXXXXXXXXXXXXXXXXXXXX";
function ledgerWith(n: number, mints: string[] = [USDC_MINT, NATIVE_SOL]): Ledger {
  const db = new Ledger(":memory:");
  db.upsertWallet(W, "SYN", "personal");
  for (let i = 0; i < n; i++) db.saveTx({ signature: `RetrySig${i}`, wallet: W, slot: i + 1, blockTime: T0 + i * 600, version: "0", status: "ok", feeLamports: 5000n,
    feePayer: "Other", walletSigned: true, signers: [W], programs: [], instructionNames: [], transfers: [],
    movements: mints.map((m) => (m === NATIVE_SOL ? { mint: m, pre: 0n, post: 1_000_000_000n, delta: 1_000_000_000n } : { mint: m, pre: 190_000_000n, post: 0n, delta: -190_000_000n })) } as Extracted, C);
  return db;
}
const minute = (ts: number) => ts - (ts % 60);
const row = (ts: number, sol: number | null, usdc: number | null, solSrc: string, usdcSrc: string): PriceRow =>
  ({ ts: minute(ts), solUsd: null, solGbp: sol, usdcGbp: usdc, gbpUsd: null, source: `SOL_GBP=${solSrc} USDC_GBP=${usdcSrc}` });
const cb = (pair: string, ts: number) => `coinbase:${pair}:1m@${minute(ts)}`;

test("prices: a retry fills only what is missing; a stored price that is still valid is never replaced or blanked", async () => {
  const db = ledgerWith(1);
  db.savePrice(row(T0, 150, null, cb("SOL-GBP", T0), "none(unreachable:coinbase_USDC-GBP_fetch_failed)"));
  // the retry brings a DIFFERENT SOL price and the missing USDC one: SOL must stay 150, USDC is filled
  const r1 = await valueMovements(db, async (ts) => row(ts, 999, 0.78, cb("SOL-GBP", ts + 60), cb("USDC-GBP", ts)));
  assert.equal(r1.valued, 2);
  let p = db.priceAt(T0)!;
  assert.equal(p.solGbp, 150);
  assert.match(p.source, new RegExp(`SOL_GBP=${cb("SOL-GBP", T0)}(\\s|$)`));
  assert.equal(p.usdcGbp, 0.78);
  // a later retry that fails everywhere never blanks out what is stored
  const db2 = ledgerWith(1);
  db2.savePrice(row(T0, 150, null, cb("SOL-GBP", T0), "none(no_candle_within_10_min)"));
  await valueMovements(db2, async (ts) => row(ts, null, null, "none(unreachable:x)", "none(unreachable:x)"));
  p = db2.priceAt(T0)!;
  assert.equal(p.solGbp, 150);
  assert.match(p.source, new RegExp(`SOL_GBP=${cb("SOL-GBP", T0)}`));
  assert.equal(priceStatus(p, "USDC"), "unreachable");          // the gap's status is updated: it is still missing
});

test("prices: retries stop after 5 minutes in total; the rest is 'not tried: time limit' and the short summary shows the missing count", async () => {
  assert.equal(PRICE_RETRY_BUDGET_MS, 5 * 60_000);
  const db = ledgerWith(5);                                       // 5 transactions, 5 different minutes, nothing stored
  let clock = 0, calls = 0;
  const r = await valueMovements(db, async (ts) => { calls++; clock += 2 * 60_000; return row(ts, null, null, "none(unreachable:x)", "none(unreachable:x)"); },
    { now: () => clock });
  assert.equal(calls, 3, "fetches at 0, 2 and 4 minutes; none started after 5");
  assert.deepEqual([r.valued, r.unreachable, r.notTried, r.missing], [0, 6, 4, 10]);
  assert.match(valuationLine(r), /Missing GBP prices: 10 \(6 unreachable, 0 no price, 4 not tried: time limit\)/);
  assert.equal(valuationLine({ valued: 3, missing: 0, unreachable: 0, noPrice: 0, notTried: 0 }), "Missing GBP prices: 0.");
  // next run starts a new budget and asks again
  clock = 0;
  const again = await valueMovements(db, async (ts) => { clock += 1000; return row(ts, 150, 0.78, cb("SOL-GBP", ts), cb("USDC-GBP", ts)); }, { now: () => clock });
  assert.deepEqual([again.valued, again.missing], [10, 0]);
});

// ---- a stored price more than 10 minutes away is missing; newest first ----

test("prices: a stored price more than 10 minutes from the transaction counts as missing and is replaced by a valid fresh one", async () => {
  const db = ledgerWith(1);
  const stale = T0 - 30 * 60;                                     // candle 30 minutes before the transaction
  db.savePrice(row(T0, 140, 0.70, cb("SOL-GBP", stale), cb("USDC-GBP", stale)));
  db.setValue("RetrySig0", W, NATIVE_SOL, 140, minute(T0));      // valued earlier from the stale price
  db.setValue("RetrySig0", W, USDC_MINT, -133, minute(T0));
  const r = await valueMovements(db, async (ts) => row(ts, 150, 0.78, cb("SOL-GBP", ts), cb("USDC-GBP", ts)));
  assert.equal(r.valued, 2, "the stale values were not re-valued");
  const p = db.priceAt(T0)!;
  assert.deepEqual([p.solGbp, p.usdcGbp], [150, 0.78]);
  assert.match(p.source, new RegExp(`SOL_GBP=${cb("SOL-GBP", T0)}`));
  const vals = db.db.prepare("SELECT mint, gbp_value FROM movements WHERE signature = 'RetrySig0' ORDER BY mint").all() as { mint: string; gbp_value: number }[];
  assert.deepEqual(vals.map((v) => v.gbp_value).sort((a, b) => a - b), [-148.2, 150]);
  // and a stale price with no fresh one: the value is cleared (missing), not kept
  const db2 = ledgerWith(1);
  db2.savePrice(row(T0, 140, 0.70, cb("SOL-GBP", stale), cb("USDC-GBP", stale)));
  db2.setValue("RetrySig0", W, NATIVE_SOL, 140, minute(T0));
  db2.setValue("RetrySig0", W, USDC_MINT, -133, minute(T0));
  const r2 = await valueMovements(db2, async (ts) => row(ts, null, null, "none(no_candle_within_10_min)", "none(no_candle_within_10_min)"));
  assert.deepEqual([r2.valued, r2.missing], [0, 2]);
});

test("prices: the newest missing prices are tried first", async () => {
  const db = ledgerWith(5);
  let clock = 0;
  const asked: number[] = [];
  await valueMovements(db, async (ts) => { asked.push(ts); clock += 2 * 60_000; return row(ts, 150, 0.78, cb("SOL-GBP", ts), cb("USDC-GBP", ts)); }, { now: () => clock });
  assert.deepEqual(asked, [T0 + 4 * 600, T0 + 3 * 600, T0 + 2 * 600], "not newest first");
});
