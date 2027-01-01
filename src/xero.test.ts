// Xero safety guard and an end-to-end synthetic run: ledger rows -> CGT events -> pooling -> per-event journals.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type TxRow } from "./pool/events.js";
import { ALLOW } from "./xero-export-events.js";
import { checkOrg } from "./xero/client.js";
import { buildEventJournals } from "./xero/event-journals.js";
import { dec, inc } from "./perps-testkit.js";

test("org guard: only the allow-listed demo organisation passes", () => {
  const demo = { Name: "Demo Company (UK)", IsDemoCompany: true };
  assert.equal(checkOrg(["Demo Company (UK)"], demo, ALLOW), null);
  assert.match(checkOrg(["Example Trading Ltd"], { Name: "Example Trading Ltd", IsDemoCompany: false }, ALLOW)!, /not on the allow list/);
  assert.match(checkOrg(["Demo Company (UK)", "Example Trading Ltd"], demo, ALLOW)!, /exactly one/);
  assert.match(checkOrg([], demo, ALLOW)!, /exactly one/);
  assert.match(checkOrg(["Demo Company (UK)"], { Name: "Demo Company (UK)", IsDemoCompany: false }, ALLOW)!, /demo company/);
  assert.match(checkOrg(["Demo Company (UK)"], { Name: "Demo Company (UK)" }, ALLOW)!, /demo company/);
  assert.match(checkOrg(["Demo Company (UK)"], { Name: "Something else", IsDemoCompany: true }, ALLOW)!, /does not match/);
});

test("allow list contains only demo organisations", () => {
  assert.ok(ALLOW.length >= 1 && ALLOW.every((a) => a.demo === true));
});

const price = (t: string) => ({ gbp: t === "SOL" ? 80 : 0.8, source: "synthetic" });
const day = (d: number, h = 12) => Date.UTC(2030, 0, d, h) / 1000;
const manual: ManualRow[] = [
  { id: "buy-sol", kind: "acquisition", ts: day(1), asset: "SOL", amount: "10", costGbp: 700, location: "Example Exchange" },
  { id: "buy-usdc", kind: "acquisition", ts: day(1), asset: "USDC", amount: "100", costGbp: 78, location: "Example Exchange" },
];
const txs: TxRow[] = [
  { signature: "FakeSwapSigAAAAAAAAAAAAAAAA", wallet: "w1", label: "SPOT", type: "swap", blockTime: day(5), feeLamports: 5000, walletPaidFee: true,
    legs: [{ symbol: "USDC", deltaRaw: -20_000_000n, gbp: -16 }, { symbol: "SOL", deltaRaw: 199_995_000n, gbp: 16 }] },
  { signature: "FakeOpenSigBBBBBBBBBBBBBBBB", wallet: "w2", label: "PERPS", type: "perps_open", blockTime: day(6), feeLamports: 5000, walletPaidFee: true,
    legs: [{ symbol: "SOL", deltaRaw: -1_000_005_000n, gbp: -80 }],
    perps: { events: [inc({ pos: "PosX", sizeAfter: 160_000_000, sizeDelta: 160_000_000, owner: "w2" })], errors: [] } },
  { signature: "FakeCloseSigCCCCCCCCCCCCCCC", wallet: "w2", label: "PERPS", type: "perps_close", blockTime: day(7), feeLamports: 5000, walletPaidFee: false,
    legs: [{ symbol: "USDC", deltaRaw: 110_000_000n, gbp: 88 }],
    perps: { events: [dec({ pos: "PosX", sizeAfter: 0, sizeDelta: 160_000_000, collBefore: 80_000_000, collAfter: 0, owner: "w2" })], errors: [] } },
];

test("end to end: balanced journals; holdings accounts equal pool cost; refs carry the tx signature", () => {
  const { events, warnings } = buildEvents(txs, manual, price);
  assert.deepEqual(warnings, []);
  const r = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  const js = buildEventJournals(events, r.rows);
  const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
  for (const j of js) assert.equal(sum(j.lines.map((l) => l.pence)), 0, j.ref);
  for (const [t, acct] of [["SOL", "SOL_HOLD"], ["USDC", "USDC_HOLD"]] as const) {
    const book = sum(js.flatMap((j) => j.lines).filter((l) => l.acct === acct).map((l) => l.pence));
    assert.ok(Math.abs(book - Math.round(r.pools.find((p) => p.token === t)!.cost * 100)) <= js.length, t);
  }
  assert.ok(js.some((j) => j.ref === "[SOLX-FakeCloseSig]"));
  assert.ok(!js.some((j) => j.kind === "perps_open"), "posting collateral is not a disposal and has no journal");
  const close = js.find((j) => j.kind === "perps_close")!;
  assert.ok(close.lines.some((l) => l.acct === "GAINLOSS"), "the close realises a gain or loss");
});

test("perps close: 1 SOL collateral at pooled average cost (700+16)/10.2 returned as £88 of USDC", () => {
  const { events } = buildEvents(txs, manual, price);
  const r = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  const close = events.find((e) => e.kind === "perps_close")!;
  const g = r.rows.filter((x) => x.eventId === close.id).reduce((s, x) => s + x.gain, 0);
  assert.ok(Math.abs(g - (88 - 716 / 10.2)) < 0.01, `gain ${g}`);   // about £17.80
});
