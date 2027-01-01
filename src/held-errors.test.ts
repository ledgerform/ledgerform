// Errors that used to be only printed now hold the event (no journal for it, nor for later events in its coin), and
// the accepted list: unknown transactions the owner has looked at that moved nothing (e.g. spam). Synthetic data only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acceptable, parseAccepted, readAccepted, splitUnknowns } from "./ledger/accepted.js";
import { buildEvents, type ManualRow, type PriceAt, type TxRow } from "./pool/events.js";
import { heldEvents } from "./pool/held.js";
import { poolFrom } from "./pool.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const T = 1797600000, DAY = 86400;
const prices: PriceAt = (t) => ({ gbp: t === "SOL" ? 100 : 0.8, source: "test" });
const SOL = (n: number) => BigInt(Math.round(n * 1e9)), USD = (n: number) => BigInt(Math.round(n * 1e6));
const FULL = (tag: string) => `Syn${tag}`.padEnd(88, "1");
const tx = (sig: string, type: string, ts: number, legs: [string, bigint, number | null][], o: Partial<TxRow> = {}): TxRow => ({
  signature: FULL(sig), wallet: "SynWallet", label: "SPOT", type, blockTime: ts, feeLamports: 5000, walletPaidFee: false,
  legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })), ...o });
const lots: ManualRow[] = [{ id: "lotSol", kind: "acquisition", ts: T - 60 * DAY, asset: "SOL", amount: "20", costGbp: 1000, location: "Exchange" },
  { id: "lotUsdc", kind: "acquisition", ts: T - 60 * DAY, asset: "USDC", amount: "1000", costGbp: 800, location: "Exchange" }];
const laterSol = () => tx("LaterSol", "swap", T + DAY, [["SOL", -SOL(1), -100], ["USDC", USD(125), 100]]);
const ev = (b: ReturnType<typeof buildEvents>, id: string) => b.events.find((e) => e.id === id || e.signature === FULL(id));

test("manual entries without a link, a cost or proceeds are held with an ERROR (and later events in that coin), not skipped", () => {
  const cases: [string, ManualRow][] = [
    ["swap_out without a reference", { id: "m1", kind: "swap_out", ts: T, asset: "SOL", amount: "-1", costGbp: null, location: "x", considerationGbp: 90 }],
    ["swap_in without cost", { id: "m2", kind: "swap_in", ts: T, asset: "SOL", amount: "1", costGbp: null, location: "x", reference: "r2" }],
    ["disposal without proceeds", { id: "m3", kind: "disposal", ts: T, asset: "SOL", amount: "-1", costGbp: null, location: "x" }],
  ];
  for (const [why, m] of cases) {
    const b = buildEvents([laterSol()], [...lots, m], prices);
    const e = b.events.find((x) => x.incomplete && x.incomplete.reason.includes(why.split(" ")[0]!))!;
    assert.ok(e, `${why}: not held (${b.errors.join(" | ")})`);
    assert.deepEqual([e.acqs.length, e.disps.length], [0, 0]);
    assert.ok(b.errors.some((x) => x.includes(why.split(" ")[1]!)), `${why}: no ERROR`);
    assert.ok(heldEvents(b.events).has(ev(b, "LaterSol")!.id), `${why}: the later SOL swap is not held`);
  }
});

test("an escrow fill without both an input and an output is held (no one-sided journal, no false loss)", () => {
  const fill = tx("OneSided", "dca_fill", T, [["USDC", -USD(10), -8]], { escrowOf: "SynWallet", label: "SPOT-ESC1", wallet: "SynEscrow" });
  const b = buildEvents([fill], lots, prices);
  const e = ev(b, "OneSided")!;
  assert.match(e.incomplete?.reason ?? "", /escrow fill without both an input and an output/);
  assert.deepEqual([e.acqs.length, e.disps.length], [0, 0]);
});

test("a sponsored loan whose swap is not in the ledger is held in SOL", () => {
  const link = { role: "loan", sponsor: "SynSponsor", loan: FULL("Loan"), swap: FULL("Gone"), repay: FULL("Repay"), loanLamports: "50000000", feeLamports: "0", rentLamports: "0", feeRecipient: null, feeToThirdAddress: false } as const;
  const b = buildEvents([tx("Loan", "sponsor_loan", T, [["SOL", SOL(0.05), 5]], { link })], lots, prices);
  const e = ev(b, "Loan")!;
  assert.match(e.incomplete?.reason ?? "", /linked sponsored swap is not in the ledger/);
  assert.ok(e.incomplete!.tokens.includes("SOL"));
});

test("an unrecognised escrow transaction is held in the coins it moved", () => {
  const b = buildEvents([tx("EscOdd", "unknown", T, [["USDC", -USD(3), -2.4]], { escrowOf: "SynWallet", label: "SPOT-ESC1", wallet: "SynEscrow" })], lots, prices);
  const e = ev(b, "EscOdd")!;
  assert.match(e.incomplete?.reason ?? "", /unrecognised escrow transaction/);
  assert.ok(e.incomplete!.tokens.includes("USDC"));
});

test("a coin we do not pool moving WITH a pooled coin is held; moving on its own it is a warning only", () => {
  const withSol = buildEvents([tx("WithSol", "swap", T, [["SOL", -SOL(1), -100], ["BONK", 123_456n, null]])], lots, prices);
  assert.match(ev(withSol, "WithSol")!.incomplete?.reason ?? "", /BONK moved but is not pooled/);
  const alone = buildEvents([tx("Alone", "deposit_from_exchange", T, [["BONK", 123_456n, null]])], lots, prices);
  assert.equal(ev(alone, "Alone")?.incomplete, undefined);
  assert.ok(alone.warnings.some((w) => /BONK moved but is not pooled \(no pooled coin moved: listed, not an error\)/.test(w)), alone.warnings.join(" | "));
  assert.ok(!alone.errors.some((x) => /BONK/.test(x)));
});

test("an unrecognised transaction that moved SOL or USDC is an ERROR and is held; one that moved only an unpooled coin, or nothing, is a warning", () => {
  for (const [c, q] of [["SOL", -SOL(2)], ["USDC", USD(40)]] as [string, bigint][]) {
    const b = buildEvents([tx(`Odd${c}`, "unknown", T, [[c, q, null]]), laterSol()], lots, prices);
    const e = ev(b, `Odd${c}`)!;
    assert.match(e.incomplete?.reason ?? "", /unrecognised transaction moved/);
    assert.ok(b.errors.some((x) => /unrecognised transaction moved/.test(x)));
  }
  for (const legs of [[["JUNK", 777n, null]], []] as [string, bigint, number | null][][]) {
    const b = buildEvents([tx("Spam", "unknown", T, legs)], lots, prices);
    assert.equal(ev(b, "Spam")?.incomplete, undefined);
    assert.ok(b.warnings.some((w) => /unknown transaction/.test(w)), b.warnings.join(" | "));
    assert.ok(!b.errors.length, b.errors.join(" | "));
  }
});

test("the accepted list: an unknown that moved nothing is listed as accepted, not as a warning; an entry for one that moved something is ignored and flagged; an escrow transaction is never accepted", () => {
  const accepted = new Map([[FULL("Spam"), "spam we looked at"], [FULL("Moved"), "wrong"], [FULL("EscSpam"), "escrow"]]);
  const b = buildEvents([tx("Spam", "unknown", T, []), tx("Moved", "unknown", T + 1, [["JUNK", 1n, null]]),
    tx("EscSpam", "unknown", T + 2, [], { escrowOf: "SynWallet", label: "SPOT-ESC1", wallet: "SynEscrow" })], lots, prices, { accepted });
  assert.equal(b.accepted.length, 1);
  assert.match(b.accepted[0]!, /spam we looked at/);
  assert.ok(!b.warnings.some((w) => w.startsWith(FULL("Spam").slice(0, 8)) && /unknown transaction/.test(w)));
  assert.ok(b.warnings.some((w) => /accepted list entry ignored: it moved something/.test(w)));
  assert.ok(ev(b, "EscSpam")!.incomplete, "an escrow transaction was accepted");
  // through poolFrom: the list's own warning comes first, accepted items are returned apart
  const p = poolFrom([tx("Spam", "unknown", T, [])], lots, prices, { accepted, acceptedWarning: "accepted list not used (x: y)" });
  assert.equal(p.warnings[0], "accepted list not used (x: y)");
  assert.equal(p.accepted.length, 1);
});

test("the accepted list file: the example is empty and valid; a missing file is an empty list without a warning; a bad one is an empty list WITH a warning, never an error", () => {
  const ex = readAccepted(path.join(ROOT, "config", "accepted.example.json"));
  assert.deepEqual([ex.accepted.size, ex.warning], [0, null]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-acc-"));
  assert.deepEqual(readAccepted(path.join(dir, "accepted.json")), { accepted: new Map(), warning: null });
  for (const bad of ["not json", "[]", '{"accepted": 3}', '{"accepted": [{"signature": "short"}]}']) {
    const r = parseAccepted(bad, "accepted.json");
    assert.equal(r.accepted.size, 0);
    assert.match(r.warning ?? "", /accepted list not used \(accepted\.json: .*\); treated as empty/);
  }
  const good = parseAccepted(JSON.stringify({ accepted: [{ signature: FULL("Spam"), why: "spam" }] }), "accepted.json");
  assert.deepEqual([good.accepted.get(FULL("Spam")), good.warning], ["spam", null]);
});

test("the ledger summary splits unknowns into open, accepted (moved nothing) and ignored entries (moved something)", () => {
  const u = [{ signature: FULL("A"), legs: 0, paid: 0, escrow: 0 }, { signature: FULL("B"), legs: 1, paid: 0, escrow: 0 }, { signature: FULL("C"), legs: 0, paid: 0, escrow: 0 },
    { signature: FULL("D"), legs: 0, paid: 0, escrow: 1 }];
  const s = splitUnknowns(u, new Map([[FULL("A"), "x"], [FULL("B"), "y"], [FULL("D"), "z"]]), acceptable);
  assert.deepEqual([s.open.map((x) => x.signature.slice(3, 4)), s.accepted.map((x) => x.signature.slice(3, 4)), s.ignored.map((x) => x.signature.slice(3, 4))],
    [["B", "C", "D"], ["A"], ["B", "D"]]);
});
