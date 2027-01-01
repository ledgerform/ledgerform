import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { buildEventJournals } from "./xero/event-journals.js";

const price = () => ({ gbp: 100, source: "test" });
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const lot: ManualRow = { id: "cb-usdc", kind: "acquisition", ts: 1797000000, asset: "USDC", amount: "100", costGbp: 78.5, location: "Coinbase" };
const swap: TxRow = { signature: "FakeSwapSig1111111111111111", wallet: "w", label: "SPOT", type: "swap", blockTime: 1797000600, feeLamports: 5000, walletPaidFee: true,
  legs: [{ symbol: "USDC", deltaRaw: -15_000_000n, gbp: -12.00 }, { symbol: "SOL", deltaRaw: 119_995_000n, gbp: 12.00 }] };
const transfer: TxRow = { ...swap, signature: "FakeXferSig1111111111111111", type: "deposit_from_exchange", walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 50_000_000n, gbp: 40.00 }] };

function journalsFor(txs: TxRow[], manual: ManualRow[]) {
  const { events } = buildEvents(txs, manual, price);
  const r = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  return buildEventJournals(events, r.rows);
}

test("purchase from personal funds: Dr USDC holdings, Cr personal funds", () => {
  const [j] = journalsFor([], [lot]);
  assert.deepEqual(j!.lines.map((l) => [l.acct, l.pence]), [["USDC_HOLD", 7850], ["FUNDING", -7850]]);
  assert.match(j!.ref, /^\[SOLX-M-cb-usdc\]$/);
});

test("swap: Dr SOL at value, Cr USDC at pooled cost, gain/loss balances; no journal for a transfer", () => {
  const js = journalsFor([swap, transfer], [lot]);
  const sw = js.find((j) => j.kind === "swap")!;
  assert.equal(sum(sw.lines.map((l) => l.pence)), 0);
  assert.equal(sw.lines.find((l) => l.acct === "USDC_HOLD")!.pence, -1178);   // 15 x 0.785 pooled cost
  assert.ok(sw.lines.some((l) => l.acct === "GAINLOSS"));
  assert.match(sw.narration, /tx FakeSwap…111111/);
  assert.ok(!js.some((j) => j.kind === "deposit_from_exchange"), "transfers between own wallets/custody have no journal");
});

// ---- changed check / correction ----
import { adjustmentJournal, diffJournal, remainingCorrection } from "./xero/event-journals.js";
const codes = { SOL_HOLD: "SOLHT", USDC_HOLD: "USDCHT", POL_HOLD: "POLHT", BTC_HOLD: "BTCHT", ETH_HOLD: "ETHHT", USDT_HOLD: "USDTHT", GAINLOSS: "SOLGT", FUNDING: "850" } as const;

test("changed check: only account+option pairs that differ are reported", () => {
  const [j] = journalsFor([], [{ ...lot, costGbp: 118.4 }]);
  const demo = [{ code: "USDCHT", pence: 12000, option: "CUSTODIAL" }, { code: "850", pence: -12000, option: "CUSTODIAL" }];
  const d = diffJournal(j!, demo, codes);
  assert.deepEqual(d.map((r) => [r.acct, r.have, r.want]), [["FUNDING", -12000, -11840], ["USDC_HOLD", 12000, 11840]]);
  assert.deepEqual(diffJournal(j!, [{ code: "USDCHT", pence: 11840, option: "CUSTODIAL" }, { code: "850", pence: -11840, option: "CUSTODIAL" }], codes), []);
});

test("correction: balances, lists the refs, and is not needed once an ADJ draft covers it", () => {
  const rows = [{ acct: "USDC_HOLD" as const, option: "CUSTODIAL", have: 12000, want: 11840 }, { acct: "FUNDING" as const, option: "CUSTODIAL", have: -12000, want: -11840 }];
  const rem = remainingCorrection(rows, [], codes);
  const adj = adjustmentJournal("2026-03-14", rem, ["[SOLX-M-x]"], "lot cost corrected")!;
  assert.equal(adj.ref, "[SOLX-ADJ-20260314]");
  assert.equal(sum(adj.lines.map((l) => l.pence)), 0);
  assert.match(adj.narration, /\[SOLX-M-x\].*lot cost corrected/);
  const covered = remainingCorrection(rows, adj.lines.map((l) => ({ code: codes[l.acct], pence: l.pence, option: l.option })), codes);
  assert.equal(covered.size, 0);
  assert.equal(adjustmentJournal("2026-03-14", covered, [], "x"), null);
  const partial = remainingCorrection(rows, [{ code: "USDCHT", pence: -10, option: "CUSTODIAL" }], codes);
  assert.equal(partial.get("USDC_HOLD|CUSTODIAL"), -150);                 // (11840 - 12000) - (-10)
});

test("a GBP-only manual entry (card fee) is skipped quietly by pooling", () => {
  const { events, warnings } = buildEvents([], [{ id: "fee", kind: "fee", ts: 1797000000, asset: "GBP", amount: "-1.00", costGbp: null, location: "example card fee" }], price);
  assert.equal(events.length, 0); assert.equal(warnings.length, 0);
});
