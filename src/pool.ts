// UK CGT pooling report for an individual's SOL/USDC (same-day, 30-day, Section 104). Read-only on ledger.db.
//   node dist/pool.js            writes data/reports/cgt-<UK date>.md and .csv (personal data, gitignored) and prints the summary
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { matchAll, type MatchRow, type Token } from "./pool/cgt.js";
import { buildEvents, DECIMALS, type Event, ukDate } from "./pool/events.js";
import { priceLookup, readManual, readTxs } from "./pool/read.js";
import { stockPerpsLabels } from "./ledger/config.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DB_FILE = path.join(ROOT, "data", "ledger.db");

/** Dust tolerance for the pooled-vs-holdings check, in base units. */
export const DUST: Record<Token, number> = { SOL: 10_000, USDC: 10, POL: 10 };

/** Pooled quantity must equal everything owned (wallets + custodial + escrow/collateral) per token. */
export function poolVsHoldings(pools: { token: Token; qty: number }[], holdings: Map<Token, number>) {
  return pools.map((p) => { const h = holdings.get(p.token) ?? 0; return { token: p.token, pooled: p.qty, held: h, diff: p.qty - h, ok: Math.abs(p.qty - h) <= DUST[p.token] }; });
}

/** Realised crypto gains per wallet label for a tax year (UK, 6 Apr - 5 Apr), plus stock-perp P&L per wallet. */
export function walletPnl(events: Event[], rows: MatchRow[], stockPerps: { wallet: string; date: string; pnlGbp: number }[], from = "2026-04-06", to = "2027-04-05") {
  const ev = new Map(events.map((e) => [e.id, e] as [string, Event]));
  const crypto = new Map<string, number>(), stocks = new Map<string, number>();
  for (const r of rows) if (r.date >= from && r.date <= to) { const w = ev.get(r.eventId)?.wallet ?? "?"; crypto.set(w, (crypto.get(w) ?? 0) + r.gain); }
  for (const s of stockPerps) if (s.date >= from && s.date <= to) stocks.set(s.wallet, (stocks.get(s.wallet) ?? 0) + s.pnlGbp);
  return { crypto, stocks };
}

export function runPool(db: DatabaseSync) {
  let stock = new Set<string>();
  try { stock = stockPerpsLabels(); } catch { /* no config (e.g. tests): no stock-perp wallets */ }
  const { events, warnings, errors, holdings, stockPerps } = buildEvents(readTxs(db), readManual(db), priceLookup(db), { stockPerps: stock });
  const acqs = events.flatMap((e) => e.acqs), disps = events.flatMap((e) => e.disps);
  const res = matchAll(acqs, disps);
  const check = poolVsHoldings(res.pools, holdings);
  for (const c of check) if (!c.ok) errors.push(`pool vs holdings: ${c.token} pooled ${c.pooled} vs held ${c.held} (diff ${c.diff} base units)`);
  const pnl = walletPnl(events, res.rows, stockPerps);
  return { events, rows: res.rows, pools: res.pools, warnings: [...warnings, ...res.warnings], errors, check, stockPerps, pnl };
}

const q = (t: Token, raw: number) => (raw / 10 ** DECIMALS[t]).toFixed(DECIMALS[t]);
const g = (x: number) => x.toFixed(2);

type PoolResult = ReturnType<typeof runPool>;

/** The report (markdown lines). */
export function reportMarkdown(r: PoolResult, at = new Date().toISOString().slice(0, 16)): string[] {
  const { events, rows, pools, warnings, errors, check, stockPerps, pnl } = r;
  const ev = new Map(events.map((e) => [e.id, e] as [string, Event]));
  const md: string[] = [`> ${INDIVIDUALS_NOTICE}`, "", `# UK CGT pooling (personal) - ${at}Z`, "",
    "Rules: same-day, then 30-day (acquisitions in the 30 days after), then Section 104 pool, per token. Swaps are disposals.",
    "Treatment points to be confirmed by an adviser: perps collateral not disposed until close; network fees paid in SOL are small disposals at market value and an incidental cost of the swap/close they belong to.", "",
    "## Disposals", "", "| date | event | token | qty | proceeds £ | allowable cost £ | gain £ | rule |", "|---|---|---|---:|---:|---:|---:|---|"];
  let tg = 0, tp = 0, tc = 0;
  for (const r of rows as MatchRow[]) {
    const e = ev.get(r.eventId)!;
    tg += r.gain; tp += r.proceeds; tc += r.cost;
    if (r.proceeds >= 0.005 || r.cost >= 0.005)
      md.push(`| ${r.date} | ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id} | ${r.token} | ${q(r.token, r.qty)} | ${g(r.proceeds)} | ${g(r.cost)} | ${g(r.gain)} | ${r.rule}${r.acqDate && r.rule === "30-day" ? ` (acq ${r.acqDate})` : ""} |`);
  }
  const tiny = rows.filter((r) => r.proceeds < 0.005 && r.cost < 0.005).length;
  md.push("", `Totals: proceeds £${g(tp)}, allowable cost £${g(tc)}, net gain/loss £${g(tg)}. (${tiny} fee disposal(s) under £0.01 not shown; in the CSV.)`, "",
    "## Pools at end", "", "| token | qty | cost £ | average £/unit |", "|---|---:|---:|---:|");
  for (const p of pools) md.push(`| ${p.token} | ${q(p.token, p.qty)} | ${g(p.cost)} | ${p.qty ? (p.cost / (p.qty / 10 ** DECIMALS[p.token])).toFixed(4) : "-"} |`);
  md.push("", "## P&L by wallet, tax year 2026/27", "", ...[...pnl.crypto].map(([w, v]) => `- ${w}: crypto realised £${g(v)}`),
    ...[...pnl.stocks].map(([w, v]) => `- ${w}: stock perps £${g(v)} (non-crypto derivative: separate treatment, adviser to confirm)`));
  if (stockPerps.length) md.push("", "## Stock perps (non-crypto derivatives, reported only)", "", "| date | wallet | tx | posted £ | received £ | P&L £ |", "|---|---|---|---:|---:|---:|",
    ...stockPerps.map((s) => `| ${s.date} | ${s.wallet} | ${s.signature.slice(0, 8)} | ${g(s.postedGbp)} | ${g(s.receivedGbp)} | ${g(s.pnlGbp)} |`));
  md.push("", "## Pool vs holdings", "", ...check.map((c) => `- ${c.token}: pooled ${q(c.token, c.pooled)} vs held ${q(c.token, c.held)} - ${c.ok ? "OK" : "MISMATCH"}`));
  md.push("", "## ERRORS", "", ...(errors.length ? errors.map((e) => `- **${e}**`) : ["- none"]));
  md.push("", "## Warnings", "", ...(warnings.length ? warnings.map((w) => `- ${w}`) : ["- none"]));
  return md;
}

/** The CSV (lines), one row per matched disposal. */
export function reportCsv(r: PoolResult): string[] {
  const ev = new Map(r.events.map((e) => [e.id, e] as [string, Event]));
  const csv = [`# ${INDIVIDUALS_NOTICE}`, "date,event,signature,wallet,token,qty,proceeds_gbp,cost_gbp,gain_gbp,rule,matched_acquisition_date,price_source"];
  for (const x of r.rows as MatchRow[]) {
    const e = ev.get(x.eventId)!;
    csv.push([x.date, e.kind, e.signature ?? e.id, e.wallet, x.token, q(x.token, x.qty), x.proceeds.toFixed(6), x.cost.toFixed(6), x.gain.toFixed(6), x.rule, x.acqDate ?? "", e.priceSource].join(","));
  }
  return csv;
}

function main() {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const r = runPool(db);
  db.close();
  const md = reportMarkdown(r), csv = reportCsv(r);
  const out = path.join(ROOT, "data", "reports");
  fs.mkdirSync(out, { recursive: true });
  const day = ukDate(Math.floor(Date.now() / 1000));
  fs.writeFileSync(path.join(out, `cgt-${day}.md`), md.join("\n") + "\n");
  fs.writeFileSync(path.join(out, `cgt-${day}.csv`), csv.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
