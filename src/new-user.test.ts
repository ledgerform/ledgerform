// What a new user meets first: tracking options from their own wallet labels, the basic --commit gate, a first run that
// gives the same answer as a second, all-or-nothing manual entries, and clear messages for the usual first mistakes.
// Everything here is made up: wallets, escrows, signatures, amounts and entries are invented.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { ownWallets, USDC_MINT } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import { extract } from "./ledger/extract.js";
import { addManualEntries } from "./ledger/manual.js";
import { rejudgeTouching } from "./ledger/reclassify.js";
import { openLedgerReadOnly } from "./pool.js";
import { buildEvents, type PriceAt, type TxRow } from "./pool/events.js";
import { fakeAddress, fakeSignature, fakeTx, tokenTransfer } from "./testkit.js";
import { commitRefusal } from "./xero/gate.js";
import { buildEventJournals } from "./xero/event-journals.js";
import { trackingOptions } from "./xero/tracking.js";
import { matchAll } from "./pool/cgt.js";

const MAIN = fakeAddress("FakeMainWa11et");

// ---- 2. tracking options from the user's own labels ----

test("tracking options: built from the user's own wallet labels (a wallet called \"main\"), plus CUSTODIAL and order escrows; none of another user's names", () => {
  const labels = Object.values(ownWallets({ main: MAIN, owners: { main: "personal" } }));
  assert.deepEqual(labels, ["MAIN"]);
  const price: PriceAt = () => ({ gbp: 100, source: "test" });
  const buy: TxRow = { signature: "SynMainBuy", wallet: MAIN, label: "MAIN", type: "deposit_from_exchange", blockTime: 1797500000, feeLamports: 5000, walletPaidFee: false,
    legs: [{ symbol: "SOL", deltaRaw: 2_000_000_000n, gbp: 200 }] };
  const sell: TxRow = { ...buy, signature: "SynMainSell", type: "swap", blockTime: 1797600000, legs: [{ symbol: "SOL", deltaRaw: -1_000_000_000n, gbp: -100 }, { symbol: "USDC", deltaRaw: 125_000_000n, gbp: 100 }] };
  const b = buildEvents([buy, sell], [], price);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const journals = buildEventJournals(b.events, r.rows);
  const opts = trackingOptions([...labels, "MAIN-ESC1"], journals);
  assert.deepEqual(opts, ["CUSTODIAL", "MAIN", "MAIN-ESC1"]);
  for (const j of journals) for (const l of j.lines) assert.ok(opts.includes(l.option), `journal option ${l.option} not created`);
  for (const other of ["DCA", "SPOT", "PERPS", "USDC", "STOCKS"]) assert.ok(!opts.includes(other));
});

// ---- 3. the basic gate ----

const okPool = { check: [{ token: "SOL", ok: true, diff: 0 }], untiedErrors: [] as string[] };
const okChain = { pass: true, reason: "Reconciliation PASS (1/1)." };

test("--commit is refused on a pool mismatch, a failed or missing chain check, or any error not tied to a held event", () => {
  assert.equal(commitRefusal(okPool, okChain), null);
  assert.match(commitRefusal({ ...okPool, check: [{ token: "SOL", ok: false, diff: 5 }] }, okChain) ?? "", /REFUSED.*pool.*SOL/);
  assert.match(commitRefusal(okPool, { pass: false, reason: "no ledger run with a balance check against the chain" }) ?? "", /REFUSED.*chain/);
  assert.match(commitRefusal({ ...okPool, untiedErrors: ["something unexplained"] }, okChain) ?? "", /REFUSED.*1 error/);
});

// ---- 4. a first run gives the same answer as a second ----

test("a newly learned order escrow: the stored transactions that touch it are judged again in the same run", () => {
  const ESC = fakeAddress("FakeOrderEscrow"), ESC_USDC = fakeAddress("FakeEscUsdcAcct"), MAIN_USDC = fakeAddress("FakeMainUsdcAcct");
  const db = new Ledger(":memory:");
  db.upsertWallet(MAIN, "MAIN", "personal");
  // 40 USDC comes back to the wallet from its order's escrow
  const raw = fakeTx({ sig: fakeSignature("EscBack"), feePayer: MAIN, others: [ESC, ESC_USDC, MAIN_USDC],
    tokens: [{ index: 2, owner: ESC, mint: USDC_MINT, pre: 40_000_000n, post: 0n }, { index: 3, owner: MAIN, mint: USDC_MINT, pre: 0n, post: 40_000_000n }],
    instructions: [tokenTransfer(ESC_USDC, MAIN_USDC, USDC_MINT, 40_000_000n, ESC)] });
  const other = fakeTx({ sig: fakeSignature("Unrelated"), feePayer: MAIN, others: [] });
  const before: Context = { own: { [MAIN]: "MAIN" }, exchanges: {}, recurringSigners: [], dustMaxLamports: 10_000, dcaOrders: new Map() };
  for (const t of [raw, other]) { db.saveRaw(t.transaction.signatures[0]!, t); const x = extract(t, MAIN); db.saveTx(x, classify(x, before)); }
  const first = (db.db.prepare("SELECT type FROM classifications WHERE signature = ?").get(fakeSignature("EscBack")) as { type: string }).type;
  assert.notEqual(first, "dca_withdraw");
  // the sync learns the order (its escrow) from a later deposit: the ledger registers it as an escrow of the wallet
  const after: Context = { ...before, own: { ...before.own, [ESC]: "MAIN-ESC1" }, dcaOrders: new Map([[ESC, { wallet: MAIN, inputMint: USDC_MINT }]]),
    escrows: { [ESC]: { parent: MAIN, inputMint: USDC_MINT } } };
  assert.equal(rejudgeTouching(db, after, [ESC]), 1);
  assert.equal((db.db.prepare("SELECT type FROM classifications WHERE signature = ?").get(fakeSignature("EscBack")) as { type: string }).type, "dca_withdraw");
});

// ---- 5. manual entries: all or nothing ----

const entry = (o: Record<string, unknown> = {}) => ({ id: "buy-1", owner: "personal", kind: "acquisition", ts: 1790000000, asset: "SOL", amount: "2", cost_gbp: "150",
  location: "Example Exchange", ...o });

test("manual entries: a good file is added; one bad entry adds nothing and names the entry and the field", () => {
  const db = new Ledger(":memory:");
  assert.deepEqual(addManualEntries(db, [entry()]), ["buy-1"]);
  const count = () => (db.db.prepare("SELECT COUNT(*) n FROM manual_entries").get() as { n: number }).n;
  assert.throws(() => addManualEntries(db, [entry({ id: "buy-2" }), entry({ id: "sell-1", kind: "sale_gbp", amount: "-1" })]),
    /sell-1.*consideration_gbp.*Nothing was added/s);
  assert.throws(() => addManualEntries(db, [entry({ id: "buy-3", ts: "2026-05-01" })]), /buy-3.*ts.*Unix seconds/s);
  assert.throws(() => addManualEntries(db, [entry({ id: "buy-4", amount: 2 })]), /buy-4.*amount.*string/s);
  assert.throws(() => addManualEntries(db, [entry({ id: "dup" }), entry({ id: "dup" })]), /dup.*twice/s);
  assert.throws(() => addManualEntries(db, { id: "x" }), /list/);
  assert.equal(count(), 1, "a bad file added some of its entries");
});

test("manual entries: a linked deposit before the ledger has synced gives a clear message, and nothing is added", () => {
  const db = new Ledger(":memory:");
  assert.throws(() => addManualEntries(db, [entry({ id: "ok-1" }), entry({ id: "lot-1", linked_deposits: [fakeSignature("SomeDeposit")] })]),
    /lot-1.*not in the ledger.*npm run ledger.*Nothing was added/s);
  assert.equal((db.db.prepare("SELECT COUNT(*) n FROM manual_entries").get() as { n: number }).n, 0);
});

// ---- 6. clear messages for the usual first mistakes ----

test("an example (made-up) address left in config/wallets.json names the key and says to put your own address", () => {
  assert.throws(() => ownWallets({ main: "FakeSpotWa11et1111111111111111111111111111", owners: { main: "personal" } }),
    /"main".*not a Solana address.*example.*your own public wallet address/s);
});

test("running the pool before the ledger: a clear message, not a database error", () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lf-")), "ledger.db");
  assert.throws(() => openLedgerReadOnly(missing), /No ledger yet.*npm run ledger/s);
  assert.equal(fs.existsSync(missing), false, "opening created a database");
});

test("the example manual entries file is accepted as it stands (its comment line is skipped)", async () => {
  const { ROOT } = await import("./ledger/config.js");
  const db = new Ledger(":memory:");
  const ex = JSON.parse(fs.readFileSync(path.join(ROOT, "config", "manual-entries.example.json"), "utf8"));
  assert.deepEqual(addManualEntries(db, ex), ["buy-1", "sell-1"]);
});

test("manual entries: a fee (e.g. a card fee paid in pounds) and null for a pound value that does not apply are accepted", () => {
  const db = new Ledger(":memory:");
  assert.deepEqual(addManualEntries(db, [entry({ id: "card-fee", kind: "fee", asset: "GBP", amount: "-1.99", cost_gbp: null, consideration_gbp: null, fee_gbp: "1.99" }),
    entry({ id: "coin-fee", kind: "fee", asset: "USDC", amount: "-0.5", cost_gbp: null })]), ["card-fee", "coin-fee"]);
});

test("every bad address is named in one message, not just the first", () => {
  assert.throws(() => ownWallets({ spot: "FakeSpotWa11et1111111111111111111111111111", perps: "FakePerpsWa11et111111111111111111111111111", owners: { spot: "personal", perps: "personal" } }),
    (e: Error) => /"spot"/.test(e.message) && /"perps"/.test(e.message));
});

test("LEDGER_DB is the database for the pool and the export too (the export's gate reads the database it exports)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { ROOT } = await import("./ledger/config.js");
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lf-")), "other.db");
  for (const script of ["pool.js", "xero-export-events.js"]) {
    let out = "";
    try { execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "dist", script)], { env: { ...process.env, LEDGER_DB: missing, HOME: path.dirname(missing) }, encoding: "utf8", stdio: "pipe" }); }
    catch (e) { out = String((e as { stderr?: string }).stderr ?? "") + String((e as { stdout?: string }).stdout ?? ""); }
    assert.match(out, /other\.db/, `${script} did not use LEDGER_DB`);
    assert.equal(fs.existsSync(missing), false);
  }
});
