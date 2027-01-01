// SOL wallet ledger: reads the public on-chain history of the configured wallets into data/ledger.db,
// classifies each transaction, values it in GBP and reconciles balances to the chain to the lamport.
// Read-only: public addresses, public RPC and public price APIs. No keys, no signing, no Xero writes.
//   node dist/ledger.js                 sync + value + reconcile, write data/summaries/<date>.md
//   node dist/ledger.js --reclassify    re-run the classifier over stored transactions (no tx refetch)
//   node dist/ledger.js --add-manual f  upsert manual entries (JSON array) and exit
import fs from "node:fs";
import path from "node:path";
import { acceptable, acceptedNote, readAccepted, splitUnknowns } from "./ledger/accepted.js";
import { classify, type Context } from "./ledger/classify.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";
import { DATA_DIR, DB_FILE, loadCounterparties, loadWallets, MINTS, NATIVE_SOL, ownWallets, USDC_MINT, WSOL_MINT } from "./ledger/config.js";
import { Ledger, units } from "./ledger/db.js";
import { addManualEntries } from "./ledger/manual.js";
import { extract } from "./ledger/extract.js";
import { linkSponsoredSwaps } from "./ledger/sponsor.js";
import { recLine, type RecRow, solRow } from "./ledger/reconcile.js";
import { recheckUnknowns, rejudgeTouching } from "./ledger/reclassify.js";
import { pricesAt } from "./ledger/prices.js";
import { type Valuation, valuationLine, valueMovements } from "./ledger/valuation.js";
import { getBalance, getTokenBalances, getTransaction, newSignatures, rpcCalls } from "./ledger/solana.js";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

/** A setup problem (config missing or wrong): its message only, no stack trace, exit 2. */
function setup<T>(f: () => T): T {
  try { return f(); } catch (e) {
    const m = (e as NodeJS.ErrnoException).code === "ENOENT" ? `${(e as { path?: string }).path ?? "a config file"} is missing: copy the .example.json file next to it (see the README, First run)` : (e as Error).message;
    console.error(m); process.exit(2);
  }
}
const wallets = setup(() => loadWallets()) as ReturnType<typeof loadWallets> & { owners?: Record<string, string> };
const own = setup(() => ownWallets(wallets));
const cp = setup(() => loadCounterparties());
const ledger = new Ledger(DB_FILE);
const ownerOf = (label: string) => wallets.owners?.[label.toLowerCase()] ?? "personal";
for (const [addr, label] of Object.entries(own)) ledger.upsertWallet(addr, label, ownerOf(label));

// DCA order escrows learned from deposits become sub-accounts of their wallet: synced, reconciled, classified.
const escrows: Record<string, { parent: string; inputMint: string }> = {};
function addEscrows(): string[] {
  const added: string[] = [];
  // already-registered escrows first (kept even if a reclassify cleared dca_orders), with their existing labels
  for (const e of ledger.escrowWallets()) {
    if (escrows[e.address] || !own[e.parent]) continue;
    escrows[e.address] = { parent: e.parent, inputMint: e.inputMint ?? USDC_MINT };
    own[e.address] = e.label;
    added.push(e.address);
  }
  for (const [order, o] of ledger.dcaOrders()) {
    if (escrows[order] || !own[o.wallet]) continue;
    const parentLabel = own[o.wallet]!;
    const used = new Set(Object.values(own));
    let n = 1;
    while (used.has(`${parentLabel}-ESC${n}`)) n++;
    const label = `${parentLabel}-ESC${n}`;
    escrows[order] = { parent: o.wallet, inputMint: o.inputMint };
    own[order] = label;
    ledger.upsertWallet(order, label, ownerOf(parentLabel), o.wallet);
    added.push(order);
  }
  return added;
}
addEscrows();

function context(): Context {
  return { own, exchanges: cp.exchanges, recurringSigners: cp.jupiterRecurringSigners, dustMaxLamports: cp.dustMaxLamports, dcaOrders: ledger.dcaOrders(), escrows };
}

async function sync(): Promise<{ sig: string; wallet: string }[]> {
  const pending: { sig: string; wallet: string; slot: number }[] = [];
  for (const addr of Object.keys(own)) {
    const sigs = await newSignatures(addr, (s) => ledger.hasTx(s, addr));
    log(`${own[addr]}: ${sigs.length} new signature(s)`);
    for (const s of sigs) pending.push({ sig: s.signature, wallet: addr, slot: s.slot });
  }
  // Oldest first across all wallets, so a DCA order is learned before its fills.
  pending.sort((a, b) => a.slot - b.slot || a.sig.localeCompare(b.sig));
  for (const p of pending) {
    let tx = ledger.raw(p.sig);
    if (!tx) { tx = await getTransaction(p.sig); ledger.saveRaw(p.sig, tx); }
    const x = extract(tx, p.wallet);
    ledger.saveTx(x, classify(x, context()));
  }
  return pending.map((p) => ({ sig: p.sig, wallet: p.wallet }));
}

function reclassify(): number {
  const rows = ledger.db.prepare("SELECT t.signature, t.wallet FROM transactions t ORDER BY t.slot, t.signature").all() as { signature: string; wallet: string }[];
  ledger.db.exec("DELETE FROM dca_orders");
  for (const r of rows) {
    const tx = ledger.raw(r.signature);
    if (!tx) continue;
    const x = extract(tx, r.wallet);
    ledger.saveTx(x, classify(x, context()));
  }
  return rows.length;
}

/** Values movements, retrying every missing price within the run's time limit (ledger/valuation.ts). */
const value = () => valueMovements(ledger, (ts, until, coins) => pricesAt(ts, until, coins));

/** Link sponsored swaps (loan + swap + repayment) per wallet. Each candidate row is classified on its own again first,
 *  so a link that no longer holds (e.g. a second possible match arrived) goes back to its own classification. */
function relinkSponsored(): number {
  let changed = 0;
  for (const addr of Object.keys(own)) {
    if (escrows[addr]) continue;
    const sigs = ledger.db.prepare(`SELECT t.signature, c.type, c.link FROM transactions t JOIN classifications c USING (signature, wallet)
      WHERE t.wallet = ? AND c.type IN ('unknown', 'small_receipt', 'swap', 'sponsor_loan', 'sponsor_repay') ORDER BY t.slot, t.signature`).all(addr) as
      { signature: string; type: string; link: string | null }[];
    const rows = sigs.flatMap((r) => { const tx = ledger.raw(r.signature); if (!tx) return [];
      const x = extract(tx, addr); return [{ x, c: classify(x, context()), stored: r }]; });
    const links = linkSponsoredSwaps(rows);
    for (const r of rows) {
      const c = links.get(r.x.signature) ?? r.c;
      if (c.type === r.stored.type && (c.link ? JSON.stringify(c.link) : null) === r.stored.link) continue;
      ledger.saveClassification(r.x.signature, addr, c);
      changed++;
    }
  }
  return changed;
}

async function reconcile(): Promise<RecRow[]> {
  const out: RecRow[] = [];
  for (const [addr, label] of Object.entries(own)) {
    const bal = await getBalance(addr);
    const tok = await getTokenBalances(addr);
    const lb = ledger.balances(addr, Math.max(bal.slot, tok.slot));
    out.push(solRow(ledger, addr, label, bal.lamports, lb));
    const mints = new Set([...tok.byMint.keys(), ...[...lb.keys()].filter((m) => m !== NATIVE_SOL)]);
    for (const m of mints) {
      const c = tok.byMint.get(m) ?? 0n, l = lb.get(m) ?? 0n;
      out.push({ wallet: label, mint: m, chain: c, ledger: l, pass: c === l });
    }
  }
  return out;
}

const sym = (m: string) => MINTS[m]?.symbol ?? `${m.slice(0, 6)}…`;
const fmt = (m: string, raw: bigint | null) => (raw === null ? "ERROR" : units(raw, MINTS[m]?.decimals));

function summary(newTxs: { sig: string; wallet: string }[], rec: RecRow[], val: Valuation, now: Date) {
  const types = ledger.db.prepare(`SELECT c.type, w.label, COUNT(*) n FROM classifications c JOIN wallets w ON w.address = c.wallet
    GROUP BY c.type, w.label ORDER BY c.type`).all() as { type: string; label: string; n: number }[];
  const labels = [...new Set(Object.values(own))].sort();
  const byType = new Map<string, Record<string, number>>();
  for (const t of types) (byType.get(t.type) ?? byType.set(t.type, {}).get(t.type)!)[t.label] = t.n;
  const perWallet = ledger.db.prepare(`SELECT w.label, COUNT(*) n FROM transactions t JOIN wallets w ON w.address = t.wallet GROUP BY w.label`).all() as { label: string; n: number }[];
  const allUnknowns = ledger.db.prepare(`SELECT c.signature, w.label, c.rule, c.notes, t.block_time,
      (SELECT COUNT(*) FROM movements m WHERE m.signature = c.signature AND m.wallet = c.wallet) AS legs, (t.fee_payer = t.wallet) AS paid,
      (w.parent IS NOT NULL) AS escrow
    FROM classifications c JOIN wallets w ON w.address = c.wallet JOIN transactions t USING (signature, wallet) WHERE c.type = 'unknown' ORDER BY t.slot`).all() as
    { signature: string; label: string; rule: string; notes: string; block_time: number; legs: number; paid: number; escrow: number }[];
  // accepted (config/accepted.json): shown as accepted, not open; only a transaction that moved nothing (no movement,
  // no fee paid by the wallet, not an escrow transaction, as in the pool) can be accepted, an entry for anything else
  // is ignored and flagged. A missing or bad list never stops the run: it is empty, with a warning line.
  const acc = readAccepted();
  const split = splitUnknowns(allUnknowns, acc.accepted, acceptable);
  const unknowns = split.open;
  const newSet = new Set(newTxs.map((t) => `${t.sig}|${t.wallet}`));
  const newUnknowns = unknowns.filter((u) => newSet.has(`${u.signature}|${Object.keys(own).find((a) => own[a] === u.label)}`));
  const manual = ledger.db.prepare("SELECT owner, kind, asset, amount, cost_gbp, location, ts FROM manual_entries ORDER BY ts").all() as
    { owner: string; kind: string; asset: string; amount: string; cost_gbp: string | null; location: string; ts: number }[];
  const unconfirmed = Object.values(cp.exchanges).some((e) => !e.confirmed);
  const unlinked = (ledger.db.prepare("SELECT COUNT(*) n FROM classifications WHERE type = 'deposit_from_exchange' AND linked_lot IS NULL").get() as { n: number }).n;
  const recPass = rec.every((r) => r.pass);
  const total = perWallet.reduce((s, r) => s + r.n, 0);

  const md = [`> ${INDIVIDUALS_NOTICE}`, "",
    `# SOL ledger — ${now.toISOString().replace("T", " ").slice(0, 16)} UTC`,
    "",
    `- New transactions this run: **${newTxs.length}**. Stored (per wallet): ${labels.map((l) => `${l} ${perWallet.find((p) => p.label === l)?.n ?? 0}`).join(", ")} (total ${total}).`,
    `- Reconciliation to chain: **${recPass ? "PASS" : "FAIL"}** (${rec.filter((r) => r.pass).length}/${rec.length} wallet/mint balances agree exactly).`,
    `- Unknowns open: **${unknowns.length}** (${newUnknowns.length} new this run${split.accepted.length ? `; ${split.accepted.length} accepted, moved nothing` : ""}).`,
    ...(acc.warning ? [acceptedNote(acc.warning)] : []),
    ...(split.ignored.length ? [`- **Accepted list entries ignored (they moved something): ${split.ignored.map((u) => `\`${u.signature.slice(0, 12)}…\``).join(", ")}**`] : []),
    `- GBP valuation: ${val.valued} movement(s) valued this run. ${valuationLine(val)}`,
    `- Exchange deposits not yet linked to a purchase lot: **${unlinked}**.`,
    "",
    "## Classification (all stored transactions, per wallet)",
    "",
    `| type | ${labels.join(" | ")} |`,
    `|---|${labels.map(() => "---:").join("|")}|`,
    ...[...byType].map(([t, c]) => `| ${t} | ${labels.map((l) => c[l] ?? 0).join(" | ")} |`),
    "",
    "## Balance reconciliation (on-chain vs ledger, exact base units)",
    "",
    "| wallet | asset | on-chain | ledger | result |",
    "|---|---|---:|---:|---|",
    ...rec.map((r) => `| ${r.wallet} | ${sym(r.mint)} | ${fmt(r.mint, r.chain)} | ${fmt(r.mint, r.ledger)} | ${r.pass ? "PASS" : "**FAIL**"} |`),
    ...rec.filter((r) => r.error).map((r) => `\n- **${r.wallet} ${sym(r.mint)}: ${r.error}**`),
    "",
    "## Unknowns (need review)",
    "",
    ...(unknowns.length ? unknowns.map((u) => `- ${new Date(u.block_time * 1000).toISOString().slice(0, 16)} ${u.label} \`${u.signature.slice(0, 12)}…\`: ${u.rule}${u.notes ? ` (${u.notes})` : ""}`) : ["- none"]),
    ...(split.accepted.length ? ["", "Accepted (config/accepted.json; moved nothing):", ...split.accepted.map((u) => `- ${new Date(u.block_time * 1000).toISOString().slice(0, 16)} ${u.label} \`${u.signature.slice(0, 12)}…\``)] : []),
    "",
    "## Manual entries",
    "",
    ...(manual.length ? manual.map((m) => `- ${new Date(m.ts * 1000).toISOString().slice(0, 16)} ${m.owner} ${m.kind}: ${m.amount} ${m.asset}, cost £${m.cost_gbp ?? "?"} (${m.location})`) : ["- none"]),
    "",
    ...(unconfirmed ? ["Note: some exchange sender addresses in config/counterparties.json are not yet marked confirmed.", ""] : []),
  ].join("\n");

  const counts = [...byType].map(([t, c]) => `${t} ${Object.values(c).reduce((a, b) => a + b, 0)}`).join(", ");
  const short = [INDIVIDUALS_NOTICE,
    `SOL ledger ${now.toISOString().slice(0, 16).replace("T", " ")} UTC: ${newTxs.length} new tx, ${total} stored.`,
    recLine(rec, sym),
    `Types: ${counts}.`,
    `Unknowns: ${unknowns.length}${newUnknowns.length ? ` (${newUnknowns.length} new)` : ""}${split.accepted.length ? `, ${split.accepted.length} accepted` : ""}. Unlinked exchange deposits: ${unlinked}.`,
    ...(acc.warning ? [`Accepted list problem: ${acc.warning}.`] : []),
    valuationLine(val),
  ].join("\n");
  return { md, short, recPass };
}

async function main(): Promise<number> {
  const mi = args.indexOf("--add-manual");
  if (mi >= 0) {
    const file = args[mi + 1] ?? "";
    let entries: unknown;
    try { entries = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
      console.error(`Cannot read the manual entries file "${file}": ${(e as Error).message}. Nothing was added.`); return 1;
    }
    try { log(`manual entries added or updated: ${addManualEntries(ledger, entries).join(", ")}`); } catch (e) { console.error((e as Error).message); return 1; }
    return 0;
  }

  const now = new Date();
  const runId = Number(ledger.db.prepare("INSERT INTO runs (started_at) VALUES (?)").run(now.toISOString()).lastInsertRowid);
  if (has("--reclassify")) log(`reclassified ${reclassify()} stored transaction rows`);
  let newTxs = await sync();
  // a deposit seen in this run may have revealed a new order escrow: sync its history too (bounded)
  // and the transactions already stored that touch it are judged again now, so a first run gives the same answer as a second
  for (let pass = 0; pass < 3; pass++) {
    const found = addEscrows();
    if (!found.length) break;
    log("new DCA escrow(s) found; syncing them");
    newTxs = [...newTxs, ...await sync()];
    const again = rejudgeTouching(ledger, context(), found);
    if (again) log(`new DCA escrow(s): ${again} stored classification(s) judged again`);
  }
  const relinked = relinkSponsored();
  if (relinked) log(`sponsored swaps: ${relinked} classification(s) linked or unlinked`);
  // stored unknowns are classified again every run (a rule added since may now apply, e.g. small unrequested receipts)
  const reworded = { reworded: 0 };
  const rechecked = recheckUnknowns(ledger, context(), reworded);
  if (rechecked) log(`unknowns classified again: ${rechecked} now recognised`);
  if (reworded.reworded) log(`"no effect" rows: ${reworded.reworded} stored reason(s) brought up to date (type unchanged)`);
  const val = await value();
  let rec = await reconcile();
  if (!rec.every((r) => r.pass)) {
    // A transaction may have landed between sync and the balance read: sync once more and re-check.
    const more = await sync();
    if (more.length) { newTxs = [...newTxs, ...more]; relinkSponsored(); await value(); rec = await reconcile(); }
  }
  const s = summary(newTxs, rec, val, now);
  const dir = path.join(DATA_DIR, "summaries");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now.toISOString().slice(0, 10)}.md`);
  fs.writeFileSync(file, s.md + "\n");
  ledger.db.prepare("UPDATE runs SET finished_at = ?, new_txs = ?, summary = ? WHERE id = ?").run(new Date().toISOString(), newTxs.length, s.short, runId);
  console.log(s.md);
  log(`summary written to ${file}; rpc calls ${rpcCalls}`);
  return s.recPass ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(`${new Date().toISOString()} fatal: ${(e as Error).message}`); process.exit(2); });
