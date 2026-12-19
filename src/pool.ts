// UK CGT pooling report for an individual's SOL/USDC (same-day, 30-day, Section 104). Read-only on ledger.db.
//   node dist/pool.js            writes data/reports/cgt-<UK date>.md and .csv (personal data, gitignored) and prints the summary
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { matchAll, type MatchRow } from "./pool/cgt.js";
import { buildEvents, DECIMALS, type Event, ukDate } from "./pool/events.js";
import { priceLookup, readManual, readTxs } from "./pool/read.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DB_FILE = path.join(ROOT, "data", "ledger.db");

/** Dust tolerance for the pooled-vs-holdings check, in base units. */
export const DUST: Record<"SOL" | "USDC", number> = { SOL: 10_000, USDC: 10 };

/** Pooled quantity must equal everything owned (wallets + custodial + escrow/collateral) per token. */
export function poolVsHoldings(pools: { token: "SOL" | "USDC"; qty: number }[], holdings: Map<"SOL" | "USDC", number>) {
  return pools.map((p) => { const h = holdings.get(p.token) ?? 0; return { token: p.token, pooled: p.qty, held: h, diff: p.qty - h, ok: Math.abs(p.qty - h) <= DUST[p.token] }; });
}

export function runPool(db: DatabaseSync) {
  const { events, warnings, errors, holdings } = buildEvents(readTxs(db), readManual(db), priceLookup(db));
  const acqs = events.flatMap((e) => e.acqs), disps = events.flatMap((e) => e.disps);
  const res = matchAll(acqs, disps);
  const check = poolVsHoldings(res.pools, holdings);
  for (const c of check) if (!c.ok) errors.push(`pool vs holdings: ${c.token} pooled ${c.pooled} vs held ${c.held} (diff ${c.diff} base units)`);
  return { events, rows: res.rows, pools: res.pools, warnings: [...warnings, ...res.warnings], errors, check };
}

const q = (t: "SOL" | "USDC", raw: number) => (raw / 10 ** DECIMALS[t]).toFixed(DECIMALS[t]);
const g = (x: number) => x.toFixed(2);

function main() {
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  const { events, rows, pools, warnings, errors, check } = runPool(db);
  db.close();
  const ev = new Map(events.map((e) => [e.id, e] as [string, Event]));
  const md: string[] = [`# UK CGT pooling (personal) - ${new Date().toISOString().slice(0, 16)}Z`, "",
    "Rules: same-day, then 30-day (acquisitions in the 30 days after), then Section 104 pool, per token. Swaps are disposals.",
    "Treatment points to be confirmed by an adviser: perps collateral not disposed until close; network fees paid in SOL are small disposals at market value and an incidental cost of the swap/close they belong to.", "",
    "## Disposals", "", "| date | event | token | qty | proceeds £ | allowable cost £ | gain £ | rule |", "|---|---|---|---:|---:|---:|---:|---|"];
  const csv = ["date,event,signature,wallet,token,qty,proceeds_gbp,cost_gbp,gain_gbp,rule,matched_acquisition_date,price_source"];
  let tg = 0, tp = 0, tc = 0;
  for (const r of rows as MatchRow[]) {
    const e = ev.get(r.eventId)!;
    tg += r.gain; tp += r.proceeds; tc += r.cost;
    if (r.proceeds >= 0.005 || r.cost >= 0.005)
      md.push(`| ${r.date} | ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id} | ${r.token} | ${q(r.token, r.qty)} | ${g(r.proceeds)} | ${g(r.cost)} | ${g(r.gain)} | ${r.rule}${r.acqDate && r.rule === "30-day" ? ` (acq ${r.acqDate})` : ""} |`);
    csv.push([r.date, e.kind, e.signature ?? e.id, e.wallet, r.token, q(r.token, r.qty), r.proceeds.toFixed(6), r.cost.toFixed(6), r.gain.toFixed(6), r.rule, r.acqDate ?? "", e.priceSource].join(","));
  }
  const tiny = rows.filter((r) => r.proceeds < 0.005 && r.cost < 0.005).length;
  md.push("", `Totals: proceeds £${g(tp)}, allowable cost £${g(tc)}, net gain/loss £${g(tg)}. (${tiny} fee disposal(s) under £0.01 not shown; in the CSV.)`, "",
    "## Pools at end", "", "| token | qty | cost £ | average £/unit |", "|---|---:|---:|---:|");
  for (const p of pools) md.push(`| ${p.token} | ${q(p.token, p.qty)} | ${g(p.cost)} | ${p.qty ? (p.cost / (p.qty / 10 ** DECIMALS[p.token])).toFixed(4) : "-"} |`);
  md.push("", "## Pool vs holdings", "", ...check.map((c) => `- ${c.token}: pooled ${q(c.token, c.pooled)} vs held ${q(c.token, c.held)} - ${c.ok ? "OK" : "MISMATCH"}`));
  md.push("", "## ERRORS", "", ...(errors.length ? errors.map((e) => `- **${e}**`) : ["- none"]));
  md.push("", "## Warnings", "", ...(warnings.length ? warnings.map((w) => `- ${w}`) : ["- none"]),
    "", "Known gap: Jupiter Recurring (DCA) fills inside the order account are not yet visible in the wallet and are not pooled.");
  const out = path.join(ROOT, "data", "reports");
  fs.mkdirSync(out, { recursive: true });
  const day = ukDate(Math.floor(Date.now() / 1000));
  fs.writeFileSync(path.join(out, `cgt-${day}.md`), md.join("\n") + "\n");
  fs.writeFileSync(path.join(out, `cgt-${day}.csv`), csv.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
