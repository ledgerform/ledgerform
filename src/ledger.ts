// SOL wallet ledger: reads the public on-chain history of the configured wallets into data/ledger.db,
// classifies each transaction, values it in GBP and reconciles balances to the chain to the lamport.
// Read-only: public addresses, public RPC and public price APIs. No keys, no signing, no Xero writes.
//   node dist/ledger.js                 sync + value + reconcile, write data/summaries/<date>.md
//   node dist/ledger.js --reclassify    re-run the classifier over stored transactions (no tx refetch)
//   node dist/ledger.js --add-manual f  upsert manual entries (JSON array) and exit
import fs from "node:fs";
import path from "node:path";
import { classify, type Context } from "./ledger/classify.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";
import { DATA_DIR, DB_FILE, loadCounterparties, loadWallets, MINTS, NATIVE_SOL, ownWallets, USDC_MINT, WSOL_MINT } from "./ledger/config.js";
import { Ledger, units, type ManualEntry } from "./ledger/db.js";
import { extract } from "./ledger/extract.js";
import { pricesAt } from "./ledger/prices.js";
import { getBalance, getTokenBalances, getTransaction, newSignatures, rpcCalls } from "./ledger/solana.js";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

const wallets = loadWallets() as ReturnType<typeof loadWallets> & { owners?: Record<string, string> };
const own = ownWallets(wallets);
const cp = loadCounterparties();
const ledger = new Ledger(DB_FILE);
const ownerOf = (label: string) => wallets.owners?.[label.toLowerCase()] ?? "personal";
for (const [addr, label] of Object.entries(own)) ledger.upsertWallet(addr, label, ownerOf(label));

// DCA order escrows learned from deposits become sub-accounts of their wallet: synced, reconciled, classified.
const escrows: Record<string, { parent: string; inputMint: string }> = {};
function addEscrows(): number {
  let added = 0;
  // already-registered escrows first (kept even if a reclassify cleared dca_orders), with their existing labels
  for (const e of ledger.escrowWallets()) {
    if (escrows[e.address] || !own[e.parent]) continue;
    escrows[e.address] = { parent: e.parent, inputMint: e.inputMint ?? USDC_MINT };
    own[e.address] = e.label;
    added++;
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
    added++;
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

async function value(): Promise<{ valued: number; missing: number }> {
  let valued = 0, missing = 0;
  const rows = ledger.db.prepare(`SELECT m.signature, m.wallet, m.mint, m.delta_raw, m.decimals, t.block_time FROM movements m
    JOIN transactions t USING (signature, wallet) WHERE m.price_ts IS NULL`).all() as
    { signature: string; wallet: string; mint: string; delta_raw: string; decimals: number | null; block_time: number }[];
  for (const r of rows) {
    let p = ledger.priceAt(r.block_time);
    if (!p) { p = await pricesAt(r.block_time); ledger.savePrice(p); }
    const rate = r.mint === NATIVE_SOL || r.mint === WSOL_MINT ? p.solGbp : r.mint === USDC_MINT ? p.usdcGbp : null;
    const gbp = rate !== null && r.decimals !== null ? Math.round((Number(r.delta_raw) / 10 ** r.decimals) * rate * 100) / 100 : null;
    ledger.setValue(r.signature, r.wallet, r.mint, gbp, p.ts);
    if (gbp === null) missing++; else valued++;
  }
  return { valued, missing };
}

interface RecRow { wallet: string; mint: string; chain: bigint; ledger: bigint; pass: boolean }

async function reconcile(): Promise<RecRow[]> {
  const out: RecRow[] = [];
  for (const [addr, label] of Object.entries(own)) {
    const bal = await getBalance(addr);
    const tok = await getTokenBalances(addr);
    const lb = ledger.balances(addr, Math.max(bal.slot, tok.slot));
    const sol = (lb.get(NATIVE_SOL) ?? 0n) + ledger.openingLamports(addr);
    out.push({ wallet: label, mint: NATIVE_SOL, chain: bal.lamports, ledger: sol, pass: sol === bal.lamports });
    const mints = new Set([...tok.byMint.keys(), ...[...lb.keys()].filter((m) => m !== NATIVE_SOL)]);
    for (const m of mints) {
      const c = tok.byMint.get(m) ?? 0n, l = lb.get(m) ?? 0n;
      out.push({ wallet: label, mint: m, chain: c, ledger: l, pass: c === l });
    }
  }
  return out;
}

const sym = (m: string) => MINTS[m]?.symbol ?? `${m.slice(0, 6)}…`;
const fmt = (m: string, raw: bigint) => units(raw, MINTS[m]?.decimals);

function summary(newTxs: { sig: string; wallet: string }[], rec: RecRow[], val: { valued: number; missing: number }, now: Date) {
  const types = ledger.db.prepare(`SELECT c.type, w.label, COUNT(*) n FROM classifications c JOIN wallets w ON w.address = c.wallet
    GROUP BY c.type, w.label ORDER BY c.type`).all() as { type: string; label: string; n: number }[];
  const labels = [...new Set(Object.values(own))].sort();
  const byType = new Map<string, Record<string, number>>();
  for (const t of types) (byType.get(t.type) ?? byType.set(t.type, {}).get(t.type)!)[t.label] = t.n;
  const perWallet = ledger.db.prepare(`SELECT w.label, COUNT(*) n FROM transactions t JOIN wallets w ON w.address = t.wallet GROUP BY w.label`).all() as { label: string; n: number }[];
  const unknowns = ledger.db.prepare(`SELECT c.signature, w.label, c.rule, c.notes, t.block_time FROM classifications c
    JOIN wallets w ON w.address = c.wallet JOIN transactions t USING (signature, wallet) WHERE c.type = 'unknown' ORDER BY t.slot`).all() as
    { signature: string; label: string; rule: string; notes: string; block_time: number }[];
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
    `- Unknowns open: **${unknowns.length}** (${newUnknowns.length} new this run).`,
    `- GBP valuation: ${val.valued} movement(s) valued this run, ${val.missing} without a GBP price.`,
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
    "",
    "## Unknowns (need review)",
    "",
    ...(unknowns.length ? unknowns.map((u) => `- ${new Date(u.block_time * 1000).toISOString().slice(0, 16)} ${u.label} \`${u.signature.slice(0, 12)}…\`: ${u.rule}${u.notes ? ` (${u.notes})` : ""}`) : ["- none"]),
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
    `Reconciliation ${recPass ? "PASS" : "FAIL"} (${rec.filter((r) => r.pass).length}/${rec.length}).${recPass ? "" : " Mismatch: " + rec.filter((r) => !r.pass).map((r) => `${r.wallet} ${sym(r.mint)}`).join(", ")}`,
    `Types: ${counts}.`,
    `Unknowns: ${unknowns.length}${newUnknowns.length ? ` (${newUnknowns.length} new)` : ""}. Unlinked exchange deposits: ${unlinked}.`,
  ].join("\n");
  return { md, short, recPass };
}

async function main(): Promise<number> {
  const mi = args.indexOf("--add-manual");
  if (mi >= 0) {
    const entries = JSON.parse(fs.readFileSync(args[mi + 1] ?? "", "utf8")) as ManualEntry[];
    for (const e of entries) ledger.upsertManual(e);
    log(`manual entries upserted: ${entries.map((e) => e.id).join(", ")}`);
    return 0;
  }

  const now = new Date();
  const runId = Number(ledger.db.prepare("INSERT INTO runs (started_at) VALUES (?)").run(now.toISOString()).lastInsertRowid);
  if (has("--reclassify")) log(`reclassified ${reclassify()} stored transaction rows`);
  let newTxs = await sync();
  // a deposit seen in this run may have revealed a new order escrow: sync its history too (bounded)
  for (let pass = 0; pass < 3 && addEscrows() > 0; pass++) { log("new DCA escrow(s) found; syncing them"); newTxs = [...newTxs, ...await sync()]; }
  const val = await value();
  let rec = await reconcile();
  if (!rec.every((r) => r.pass)) {
    // A transaction may have landed between sync and the balance read: sync once more and re-check.
    const more = await sync();
    if (more.length) { newTxs = [...newTxs, ...more]; await value(); rec = await reconcile(); }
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
