// UK CGT pooling report for an individual's SOL/USDC (same-day, 30-day, Section 104). Read-only on ledger.db.
//   node dist/pool.js            writes data/reports/cgt-<UK date>.md and .csv (personal data, gitignored) and prints the summary
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { matchAll, type MatchRow, type Token } from "./pool/cgt.js";
import { buildEvents, DECIMALS, type Event, type ManualRow, type PriceAt, type TxRow, ukDate } from "./pool/events.js";
import { heldEvents, provisionalReason } from "./pool/held.js";
import { priceLookup, readManual, readTxs } from "./pool/read.js";
import { stockPerpsLabels } from "./ledger/config.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";
import { readAccepted } from "./ledger/accepted.js";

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

export type PoolResult = ReturnType<typeof poolFrom>;

/** Pools from ledger inputs (pure). `held` = events held while something is incomplete; `provisional` = why the totals
 *  are provisional, or null when nothing is incomplete. */
export function poolFrom(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt, opts: { stockPerps?: Set<string>; accepted?: Map<string, string>; acceptedWarning?: string | null } = {}) {
  const { events, warnings, errors, holdings, stockPerps, accepted } = buildEvents(txs, manual, priceAt, opts);
  const res = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  const check = poolVsHoldings(res.pools, holdings);
  for (const c of check) if (!c.ok) errors.push(`pool vs holdings: ${c.token} pooled ${c.pooled} vs held ${c.held} (diff ${c.diff} base units)`);
  const pnl = walletPnl(events, res.rows, stockPerps);
  const held = heldEvents(events);
  return { events, rows: res.rows, pools: res.pools, warnings: [...(opts.acceptedWarning ? [opts.acceptedWarning] : []), ...warnings, ...res.warnings], errors, check, stockPerps, pnl, held, accepted,
    provisional: provisionalReason(events, held) };
}

export function runPool(db: DatabaseSync) {
  let stock = new Set<string>();
  try { stock = stockPerpsLabels(); } catch { /* no config (e.g. tests): no stock-perp wallets */ }
  // the accepted list never stops the run: no file is an empty list; a bad one is empty, with a warning
  const a = readAccepted();
  return poolFrom(readTxs(db), readManual(db), priceLookup(db), { stockPerps: stock, accepted: a.accepted, acceptedWarning: a.warning });
}

/** Wallet labels and tokens whose figures depend on a held event (their totals are provisional). */
export function affected(r: PoolResult): { wallets: Set<string>; tokens: Set<string> } {
  const wallets = new Set<string>(), tokens = new Set<string>();
  for (const e of r.events) if (r.held.has(e.id)) {
    wallets.add(e.wallet);
    for (const t of e.incomplete?.tokens ?? []) tokens.add(t);
    for (const x of [...e.acqs, ...e.disps]) tokens.add(x.token);
  }
  return { wallets, tokens };
}

const q = (t: Token, raw: number) => (raw / 10 ** DECIMALS[t]).toFixed(DECIMALS[t]);
const g = (x: number) => x.toFixed(2);
const csvSafe = (s: string) => s.replace(/[,\n\r"]/g, ";");

/** The CGT report (markdown) and its CSV. While anything is incomplete, every affected total says PROVISIONAL and why,
 *  and the CSV has a status per row plus one row per incomplete event. */
export function renderReport(r: PoolResult, stamp: string): { md: string; csv: string } {
  const { events, rows, pools, warnings, errors, check, stockPerps, pnl, held, provisional } = r;
  const ev = new Map(events.map((e) => [e.id, e] as [string, Event]));
  const aff = affected(r);
  const prov = provisional ? ` PROVISIONAL (${provisional})` : "";
  const md: string[] = [`> ${INDIVIDUALS_NOTICE}`, "", `# UK CGT pooling (personal) - ${stamp}Z`, "",
    ...(provisional ? [`**PROVISIONAL: ${provisional}.** Totals marked PROVISIONAL below will change.`, ""] : []),
    "Rules: same-day, then 30-day (acquisitions in the 30 days after), then Section 104 pool, per token. Swaps are disposals.",
    "Treatment points to be confirmed by an adviser: perps collateral not disposed until close; network fees paid in SOL are small disposals at market value and an incidental cost of the swap/close they belong to.", "",
    "## Disposals", "", "| date | event | token | qty | proceeds £ | allowable cost £ | gain £ | rule |", "|---|---|---|---:|---:|---:|---:|---|"];
  const csv = [`# ${INDIVIDUALS_NOTICE}`, "date,event,signature,wallet,token,qty,proceeds_gbp,cost_gbp,gain_gbp,rule,matched_acquisition_date,price_source,status"];
  let tg = 0, tp = 0, tc = 0;
  for (const m of rows as MatchRow[]) {
    const e = ev.get(m.eventId)!;
    tg += m.gain; tp += m.proceeds; tc += m.cost;
    const h = held.get(e.id);
    if (m.proceeds >= 0.005 || m.cost >= 0.005)
      md.push(`| ${m.date} | ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id} | ${m.token} | ${q(m.token, m.qty)} | ${g(m.proceeds)} | ${g(m.cost)} | ${g(m.gain)} | ${m.rule}${m.acqDate && m.rule === "30-day" ? ` (acq ${m.acqDate})` : ""}${h ? ` HELD: ${h}` : ""} |`);
    csv.push([m.date, e.kind, e.signature ?? e.id, e.wallet, m.token, q(m.token, m.qty), m.proceeds.toFixed(6), m.cost.toFixed(6), m.gain.toFixed(6), m.rule, m.acqDate ?? "",
      csvSafe(e.priceSource), h ? `PROVISIONAL: ${csvSafe(h)}` : "final"].join(","));
  }
  for (const e of events) if (e.incomplete)
    csv.push([e.date, e.kind, e.signature ?? e.id, e.wallet, e.incomplete.tokens.join("+"), "", "", "", "", "incomplete: needs review", "",
      csvSafe(e.incomplete.reason), "INCOMPLETE: needs review (nothing booked)"].join(","));
  const tiny = rows.filter((m) => m.proceeds < 0.005 && m.cost < 0.005).length;
  md.push("", `Totals${provisional ? ` (PROVISIONAL: ${provisional})` : ""}: proceeds £${g(tp)}, allowable cost £${g(tc)}, net gain/loss £${g(tg)}. (${tiny} fee disposal(s) under £0.01 not shown; in the CSV.)`, "",
    "## Pools at end", "", "| token | qty | cost £ | average £/unit | status |", "|---|---:|---:|---:|---|");
  for (const p of pools) md.push(`| ${p.token} | ${q(p.token, p.qty)} | ${g(p.cost)} | ${p.qty ? (p.cost / (p.qty / 10 ** DECIMALS[p.token])).toFixed(4) : "-"} | ${aff.tokens.has(p.token) ? "PROVISIONAL" : "final"} |`);
  md.push("", `## P&L by wallet, tax year 2026/27${provisional ? " (PROVISIONAL where marked)" : ""}`, "",
    ...[...pnl.crypto].map(([w, v]) => `- ${w}: crypto realised £${g(v)}${aff.wallets.has(w) ? prov : ""}`),
    ...[...pnl.stocks].map(([w, v]) => `- ${w}: stock perps £${g(v)} (non-crypto derivative: separate treatment, adviser to confirm)${aff.wallets.has(w) ? prov : ""}`));
  if (stockPerps.length) md.push("", "## Stock perps (non-crypto derivatives, reported only)", "", "| date | wallet | tx | posted £ | received £ | P&L £ |", "|---|---|---|---:|---:|---:|",
    ...stockPerps.map((s) => `| ${s.date} | ${s.wallet} | ${s.signature.slice(0, 8)} | ${g(s.postedGbp)} | ${g(s.receivedGbp)} | ${g(s.pnlGbp)} |`));
  md.push("", "## Pool vs holdings", "", ...check.map((c) => `- ${c.token}: pooled ${q(c.token, c.pooled)} vs held ${q(c.token, c.held)} - ${c.ok ? "OK" : "MISMATCH"}`));
  const inc = events.filter((e) => e.incomplete);
  md.push("", "## Incomplete: needs review (nothing booked; these and the events held with them get no Xero journal)", "",
    ...(inc.length ? inc.map((e) => `- **${e.date} ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id}: ${e.incomplete!.reason}** (tokens ${e.incomplete!.tokens.join(", ")})`) : ["- none"]));
  const others = [...held].filter(([id]) => !ev.get(id)?.incomplete);
  if (others.length) md.push("", "## Held with them", "", ...others.map(([id, why]) => { const e = ev.get(id)!; return `- ${e.date} ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id}: ${why}`; }));
  md.push("", "## ERRORS", "", ...(errors.length ? errors.map((e) => `- **${e}**`) : ["- none"]));
  md.push("", "## Warnings", "", ...(warnings.length ? warnings.map((w) => `- ${w}`) : ["- none"]));
  return { md: md.join("\n") + "\n", csv: csv.join("\n") + "\n" };
}

/** The report (markdown lines) and its CSV (lines). */
export const reportMarkdown = (r: PoolResult, stamp = new Date().toISOString().slice(0, 16)) => renderReport(r, stamp).md.replace(/\n$/, "").split("\n");
export const reportCsv = (r: PoolResult) => renderReport(r, "").csv.replace(/\n$/, "").split("\n");

function main() {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const r = runPool(db);
  db.close();
  const { md, csv } = renderReport(r, new Date().toISOString().slice(0, 16));
  const out = path.join(ROOT, "data", "reports");
  fs.mkdirSync(out, { recursive: true });
  const day = ukDate(Math.floor(Date.now() / 1000));
  fs.writeFileSync(path.join(out, `cgt-${day}.md`), md);
  fs.writeFileSync(path.join(out, `cgt-${day}.csv`), csv);
  console.log(md);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
