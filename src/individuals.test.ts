// Individuals only: Ledgerform applies the UK capital gains matching rules for individuals. Companies match
// differently (HMRC CRYPTO41350), which it does not apply. The notice is in the README, on screen and in the reports
// (the ledger summary included); journal narrations carry the short form right after their reference.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INDIVIDUALS_NOTICE, NARRATION_RULES } from "./notice.js";
import { reportCsv, reportMarkdown, runPool } from "./pool.js";
import { readManual, readTxs } from "./pool/read.js";
import { adjustmentJournal, buildEventJournals } from "./xero/event-journals.js";
import { screenHeader } from "./xero-export-events.js";
import { Ledger } from "./ledger/db.js";
import { SPOT } from "./testkit.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const empty = { events: [], rows: [], pools: [], warnings: [], errors: [], check: [], stockPerps: [], pnl: { crypto: new Map(), stocks: new Map() }, held: new Map(), provisional: null };

const COMPANIES = "Companies match differently: same day, then acquisitions in the nine days before a disposal, then the pool (HMRC CRYPTO41350). Ledgerform applies only the rules for individuals (CRYPTO22200).";

test("the notice says individuals only and gives the companies' rule in the agreed words", () => {
  assert.match(INDIVIDUALS_NOTICE, /INDIVIDUALS only/);
  assert.match(INDIVIDUALS_NOTICE, /same-day, 30-day, Section 104/);
  assert.ok(INDIVIDUALS_NOTICE.endsWith(COMPANIES), INDIVIDUALS_NOTICE);
  assert.equal(NARRATION_RULES, "UK individual CGT rules");
});

test("nowhere says the companies' rule replaces the 30-day rule", () => {
  const files = [path.join(ROOT, "README.md"), ...fs.readdirSync(path.join(ROOT, "src"), { recursive: true }).map((f) => path.join(ROOT, "src", String(f)))
    .filter((f) => f.endsWith(".ts") && !f.endsWith("individuals.test.ts"))];
  for (const f of files) assert.doesNotMatch(fs.readFileSync(f, "utf8"), /in place of the 30-day rule|10-day rule/i, f);
  assert.ok(fs.readFileSync(path.join(ROOT, "README.md"), "utf8").replace(/\n> /g, " ").replace(/\s+/g, " ").includes(COMPANIES), "README lacks the companies wording");
});

test("the ledger summary starts with the notice", () => {
  const src = fs.readFileSync(path.join(ROOT, "src", "ledger.ts"), "utf8");
  assert.match(src, /const md = \[`> \$\{INDIVIDUALS_NOTICE\}`, "",/, "the ledger summary's first line is not the notice");
  assert.match(src, /const short = \[INDIVIDUALS_NOTICE,/, "the short summary does not start with the notice");
});

test("the pool report and its CSV start with the notice; the out-of-date 'known gap' line about DCA fills is gone", () => {
  const md = reportMarkdown(empty as never, "2027-01-01T00:00");
  assert.equal(md[0], `> ${INDIVIDUALS_NOTICE}`);
  assert.ok(!md.some((l) => /Known gap/.test(l)), "a DCA fill gap is claimed, but escrow fills are pooled");
  assert.equal(reportCsv(empty as never)[0], `# ${INDIVIDUALS_NOTICE}`);
});

test("the Xero export's screen output starts with the notice", () => {
  assert.equal(screenHeader(false, 0, 0)[0], INDIVIDUALS_NOTICE);
});

test("every journal narration, and a correction's, carries the short form right after the reference (never cut off at 500 characters)", () => {
  const ts = 1796000000;
  const e = { id: "M-lot", ts, date: "2026-11-30", wallet: "CUSTODIAL", kind: "manual_acquisition", note: "exchange", priceSource: "recorded cost",
    acqs: [{ id: "M-lot:a", eventId: "M-lot", token: "SOL" as const, ts, date: "2026-11-30", qty: 1e9, cost: 100 }], disps: [] };
  const [j] = buildEventJournals([e], []);
  assert.match(j!.narration, /UK individual CGT rules/);
  assert.ok(j!.narration.startsWith("[SOLX-M-lot] UK individual CGT rules."), j!.narration);
  // a correction covering 30 journals: its description is cut at 500 characters, the rules must survive
  const refs = Array.from({ length: 30 }, (_, n) => `[SOLX-SynRef${String(n).padStart(2, "0")}xxxxx]`);
  const adj = adjustmentJournal("2026-03-14", new Map([["SOL_HOLD|CUSTODIAL", 1], ["FUNDING|CUSTODIAL", -1]]), refs, "lot cost corrected after a long review")!;
  assert.equal(adj.narration.length, 500, "30 references should overflow 500 characters");
  assert.ok(adj.narration.startsWith(`${adj.ref} UK individual CGT rules.`), adj.narration.slice(0, 80));
});

test("a business wallet is refused, and the refusal says why (individuals only)", () => {
  const db = new Ledger(":memory:");
  db.upsertWallet(SPOT, "SPOT", "business:acme");
  db.db.prepare("INSERT INTO transactions (signature, wallet, slot, block_time, fee_lamports, fee_payer, status, version, programs, instructions) VALUES ('s', ?, 1, 1, '5000', ?, 'ok', '0', '', '')").run(SPOT, SPOT);
  db.db.prepare("INSERT INTO classifications (signature, wallet, type, rule, programs, notes, classified_at) VALUES ('s', ?, 'fee_only', 'r', '', '', 'x')").run(SPOT);
  assert.throws(() => readTxs(db.db), /business:acme.*refused.*INDIVIDUALS only/s);
  db.db.prepare("DELETE FROM transactions").run();
  db.db.prepare("INSERT INTO manual_entries (id, owner, kind, ts, asset, amount, location, created_at) VALUES ('m1', 'business:acme', 'acquisition', 1, 'SOL', '1', 'x', 'x')").run();
  assert.throws(() => readManual(db.db), /business:acme.*refused.*INDIVIDUALS only/s);
  void runPool; void DatabaseSync;
});

test("the README leads with the notice and makes no claim the code does not meet", () => {
  const r = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(r, /\*\*For individuals only\.\*\*/);
  assert.match(r, /CRYPTO41350/);
  assert.match(r, /first line of the CSV is this notice, not data/);
  assert.doesNotMatch(r, /reset demo company are safe/, "a reset Demo Company makes every journal be written again");
  assert.doesNotMatch(r, /gaps longer than 10 minutes are reported, not guessed/, "a missing price is valued at £0 today");
  assert.doesNotMatch(r, /pooling and export here are for personal wallets\.?$/m);
});
