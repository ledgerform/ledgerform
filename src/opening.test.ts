// Ledger.openingLamports: the SOL balance before a wallet's first recorded slot. Several SOL movements can share that
// slot, and the order they are stored in says nothing about the order they ran in. The opening balance comes from how
// they chain (each one starts where another ended); if they do not form one chain, it is an error. Made-up round
// numbers only.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Classification } from "./ledger/classify.js";
import { NATIVE_SOL } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import type { Extracted } from "./ledger/extract.js";
import { recLine, solRow } from "./ledger/reconcile.js";

const W = "SynWa11etXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const C: Classification = { type: "unknown", counterparty: null, counterpartyLabel: null, rule: "test", programs: [], notes: "" };
const SOL = (n: number) => BigInt(n * 1_000_000_000);

const tx = (signature: string, slot: number, pre: bigint, post: bigint): Extracted => ({
  signature, wallet: W, slot, blockTime: 1_700_000_000 + slot, version: "0", status: "ok", feeLamports: 5000n, feePayer: "SomeoneElse",
  walletSigned: false, signers: [], programs: [], instructionNames: [], transfers: [],
  movements: [{ mint: NATIVE_SOL, pre, post, delta: post - pre }],
});

/** Every order of three stored rows. */
const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

function ledgerWith(rows: Extracted[]): Ledger {
  const db = new Ledger(":memory:");
  db.upsertWallet(W, "SYN", "personal");
  for (const x of rows) db.saveTx(x, C);
  return db;
}

// three movements in the wallet's first slot: 0 -> 1 SOL, 1 -> 3 SOL, 3 -> 2 SOL; then a later slot: 2 -> 2.5 SOL
const FIRST_SLOT = [tx("SynIn", 100, 0n, SOL(1)), tx("SynUp", 100, SOL(1), SOL(3)), tx("SynDown", 100, SOL(3), SOL(2))];
const LATER = tx("SynLater", 101, SOL(2), SOL(2.5));

for (const order of ORDERS) {
  test(`opening: three first-slot movements stored in order ${order.join(",")} -> opening 0, the ledger ends at the last balance`, () => {
    const db = ledgerWith([...order.map((i) => FIRST_SLOT[i]!), LATER]);
    assert.equal(db.openingLamports(W), 0n);
    assert.equal((db.balances(W).get(NATIVE_SOL) ?? 0n) + db.openingLamports(W), SOL(2.5));
  });
}

test("opening: a non-zero opening balance is found from the chain, in every stored order", () => {
  const rows = [tx("SynA", 7, SOL(4), SOL(5)), tx("SynB", 7, SOL(5), SOL(4.5)), tx("SynC", 7, SOL(4.5), SOL(6))];
  for (const order of ORDERS) {
    const db = ledgerWith(order.map((i) => rows[i]!));
    assert.equal(db.openingLamports(W), SOL(4), `order ${order.join(",")}`);
    assert.equal((db.balances(W).get(NATIVE_SOL) ?? 0n) + db.openingLamports(W), SOL(6));
  }
  // one movement in the first slot: its balance before, as before
  assert.equal(ledgerWith([tx("SynOnly", 3, 700n, 100n), tx("SynNext", 4, 100n, 0n)]).openingLamports(W), 700n);
  assert.equal(ledgerWith([]).openingLamports(W), 0n);
});

test("opening: first-slot movements that do not form one chain raise an error", () => {
  // a gap: nothing ends at 60
  const gap = ledgerWith([tx("SynA", 5, 0n, 50n), tx("SynB", 5, 60n, 900n), tx("SynC", 5, 900n, 980n)]);
  assert.throws(() => gap.openingLamports(W), /chain/);
  // a fork: two movements start at 50
  const fork = ledgerWith([tx("SynA", 5, 0n, 50n), tx("SynB", 5, 50n, 100n), tx("SynC", 5, 50n, 70n)]);
  assert.throws(() => fork.openingLamports(W), /chain/);
  // a loop has two possible starting points (5 or 7): the opening balance is not determined
  const loop = ledgerWith([tx("SynA", 5, 5n, 7n), tx("SynB", 5, 7n, 5n)]);
  assert.throws(() => loop.openingLamports(W), /chain/);
});

test("opening: a chain error becomes a FAIL row and a FAIL line, not a crash of the run; neither names the wallet", () => {
  const sym = (m: string) => (m === NATIVE_SOL ? "SOL" : m);
  const ok = ledgerWith([...FIRST_SLOT, LATER]);
  const good = solRow(ok, W, "SYN", SOL(2.5), ok.balances(W));
  assert.deepEqual([good.pass, good.ledger, good.error], [true, SOL(2.5), undefined]);
  const broken = ledgerWith([tx("SynA", 5, 0n, 50n), tx("SynB", 5, 60n, 900n)]);
  let row: ReturnType<typeof solRow> | undefined;
  assert.doesNotThrow(() => { row = solRow(broken, W, "SYN", 900n, broken.balances(W)); });
  assert.equal(row!.pass, false);
  assert.equal(row!.ledger, null);
  assert.match(row!.error!, /^opening balance error: .*do not form one chain/);
  for (const k of [6, 5, 4]) assert.ok(!row!.error!.includes(W.slice(0, k)), `error names the wallet: ${row!.error}`);
  const line = recLine([good, row!], sym);
  assert.match(line, /^Reconciliation FAIL \(1\/2\)\. Mismatch: SYN SOL \(opening balance error: /);
  assert.ok(!line.includes(W.slice(0, 4)), `the line names the wallet: ${line}`);
  assert.equal(recLine([good], sym), "Reconciliation PASS (1/1).");
});
