// UK CGT pooling report for an individual's SOL/USDC (same-day, 30-day, Section 104). Read-only on ledger.db.
//   node dist/pool.js            writes data/reports/cgt-<UK date>.md and .csv (personal data, gitignored) and prints the summary
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { matchAll, type MatchRow, type Token } from "./pool/cgt.js";
import { buildEvents, DECIMALS, type Event, type ManualRow, PERPS_FLAG, type PriceAt, type TxRow, ukDate } from "./pool/events.js";
import { heldEvents, provisionalReason } from "./pool/held.js";
import { SALE_AT_OPEN_FLAG, type SaleAtOpen } from "./pool/perps.js";
import { priceLookup, readManual, readTxs } from "./pool/read.js";
import { stockPerpsLabels } from "./ledger/config.js";
import { buildEventJournals } from "./xero/event-journals.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";
import { readAccepted } from "./ledger/accepted.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The ledger database: LEDGER_DB if set, else data/ledger.db (the same for the ledger, the pool and the export). */
import { DB_FILE } from "./ledger/config.js";
export { DB_FILE };

/** Dust tolerance for the pooled-vs-holdings check, in base units. */
export const DUST: Record<Token, number> = { SOL: 10_000, USDC: 10, POL: 10, BTC: 10, ETH: 10, USDT: 10 };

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

/** One amount that explains part of a pool vs holdings mismatch (pool minus holdings, base units). */
export interface ExplainItem { coin: Token; wallet: string; amount: number; what: string }
/** A coin's mismatch, what explains it, and what is left over (0 = fully explained). */
export interface Explained { coin: Token; mismatch: number; items: ExplainItem[]; left: number }

/** Explain each coin's pool vs holdings mismatch (pool minus holdings), to the last base unit, from:
 *  - INCOMPLETE events only (never held events that were booked: they are in both the pool and the holdings): an
 *    incomplete event books nothing, so what it changed in what is owned is exactly what it adds to the mismatch: its
 *    wallet movement (fee included) and the collateral and order money it released from tracking (e.g. a close that
 *    drops the collateral still tracked on its position). Unrecognised transactions ("unknown") are never used.
 *  - dust receipts (dust_spam): tiny unsolicited amounts that are never pooled, by design: SOL only, and only up to
 *    the dust limit (DUST.SOL) per transaction. Anything larger marked as dust explains nothing.
 *  Unreadable perps events and unrecognised transactions (noExplain) never explain anything.
 *  Items are per wallet and coin; what is not explained is left over (anything left over refuses a --commit). Pure. */
export function explainMismatch(events: Event[], check: { token: Token; diff: number }[]): Explained[] {
  return check.map((c) => {
    const items: ExplainItem[] = [];
    const dust = new Map<string, { amount: number; n: number }>();
    for (const e of events) {
      const moved = e.change?.moved[c.token] ?? 0, tracked = e.change?.tracked[c.token] ?? 0;
      if (!moved && !tracked) continue;
      const who = `${e.signature ? e.signature.slice(0, 8) : e.id} ${e.date} ${e.kind}`;
      if (e.incomplete && e.kind !== "unknown" && !e.incomplete.noExplain) {
        if (moved) items.push({ coin: c.token, wallet: e.wallet, amount: -moved, what: `${who} (incomplete): wallet movement, fee included` });
        if (tracked) items.push({ coin: c.token, wallet: e.wallet, amount: -tracked, what: `${who} (incomplete): collateral and order money it released from tracking` });
      } else if (e.kind === "dust_spam" && !tracked && c.token === "SOL" && Math.abs(moved) <= DUST.SOL) {
        // dust explains only SOL, and only within the dust limit per transaction
        const d = dust.get(e.wallet) ?? { amount: 0, n: 0 };
        d.amount -= moved; d.n++;
        dust.set(e.wallet, d);
      }
    }
    for (const [w, d] of dust) items.push({ coin: c.token, wallet: w, amount: d.amount, what: `dust receipts never pooled (${d.n} transaction(s))` });
    return { coin: c.token, mismatch: c.diff, items, left: c.diff - items.reduce((s, i) => s + i.amount, 0) };
  });
}

/** Pools from ledger inputs (pure). `held` = events held while something is incomplete; `provisional` = why the totals
 *  are provisional, or null when nothing is incomplete. */
export function poolFrom(txs: TxRow[], manual: ManualRow[], priceAt: PriceAt, opts: { stockPerps?: Set<string>; accepted?: Map<string, string>; acceptedWarning?: string | null } = {}) {
  const { events, warnings, errors, errorEvents, holdings, stockPerps, perpsCloses, perpsOpen, perpsNotes, perpsSalesAtOpen, accepted, noEffect } = buildEvents(txs, manual, priceAt, opts);
  const res = matchAll(events.flatMap((e) => e.acqs), events.flatMap((e) => e.disps));
  const held = heldEvents(events);
  // ERRORs not tied to a held event: these refuse a --commit (an ERROR tied to a held event only holds that event)
  const untiedErrors = errors.filter((_, i) => { const id = errorEvents[i]; return !id || !held.has(id); });
  const check = poolVsHoldings(res.pools, holdings);
  const explain = explainMismatch(events, check);
  // a mismatch is always an ERROR (shown in full); it refuses a --commit unless incomplete events explain all of it
  for (const c of check) if (!c.ok) {
    const left = explain.find((x) => x.coin === c.token)!.left;
    const msg = `pool vs holdings: ${c.token} pooled ${c.pooled} vs held ${c.held} (diff ${c.diff} base units; ${left === 0 ? "fully explained by held events, left over 0" : `left over ${left} not explained`})`;
    errors.push(msg);
    if (left !== 0) untiedErrors.push(msg);
  }
  const pnl = walletPnl(events, res.rows, stockPerps);
  return { events, rows: res.rows, pools: res.pools, warnings: [...(opts.acceptedWarning ? [opts.acceptedWarning] : []), ...warnings, ...res.warnings], errors, untiedErrors, check, explain, stockPerps, pnl, held, perpsCloses, perpsOpen, perpsNotes, perpsSalesAtOpen, accepted, noEffect,
    provisional: provisionalReason(events, held) };
}

/** The ledger database, read-only. No database yet (the ledger has not run): a clear message, and nothing is created. */
export function openLedgerReadOnly(file: string = DB_FILE): DatabaseSync {
  if (!fs.existsSync(file)) throw new Error(`No ledger yet (${path.relative(process.cwd(), file) || file} does not exist): run \`npm run ledger\` first; it reads your wallets and creates it.`);
  return new DatabaseSync(file, { readOnly: true });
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
export function renderReport(r: PoolResult, stamp: string): { md: string; csv: string; perpsCsv: string } {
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
  // wallets with perps activity: their figures carry the perps treatment, which an accountant is to confirm
  const perpsWallets = new Set(events.filter((e) => /^perps_|stock_perp/.test(e.kind)).map((e) => e.wallet));
  const pf = (w: string) => (perpsWallets.has(w) ? ` (perps: ${PERPS_FLAG})` : "");
  md.push("", `## P&L by wallet, tax year 2026/27${provisional ? " (PROVISIONAL where marked)" : ""}`, "",
    ...[...pnl.crypto].map(([w, v]) => `- ${w}: crypto realised £${g(v)}${pf(w)}${aff.wallets.has(w) ? prov : ""}`),
    ...[...pnl.stocks].map(([w, v]) => `- ${w}: stock perps £${g(v)} (non-crypto derivative: separate treatment, adviser to confirm)${aff.wallets.has(w) ? prov : ""}`));
  if (stockPerps.length) md.push("", "## Stock perps (non-crypto derivatives, reported only)", "", "| date | wallet | tx | posted £ | received £ | P&L £ |", "|---|---|---|---:|---:|---:|",
    ...stockPerps.map((s) => `| ${s.date} | ${s.wallet} | ${s.signature.slice(0, 8)} | ${g(s.postedGbp)} | ${g(s.receivedGbp)} | ${g(s.pnlGbp)} |`));
  md.push("", `## Perps closes (${PERPS_FLAG})`, "", "Per position and trade, from the Jupiter Perps events. USD figures; the gains above are in GBP.", "",
    "| date | wallet | tx | position | trade | market | side | collateral | size $ | entry $ | exit $ | fees $ | result before fees $ | result after fees $ | close |",
    "|---|---|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---:|---|",
    ...(r.perpsCloses.length ? r.perpsCloses.map((c) => `| ${c.date} | ${c.wallet} | ${c.signature.slice(0, 8)} | ${c.position.slice(0, 4)}…${c.position.slice(-4)} | ${c.trade} | ${c.market} | ${c.side} | ${c.collateralCoin}${c.paidInCoin ? ` (paid in ${c.paidInCoin})` : ""} | ${c.sizeUsd.toFixed(2)} | ${c.entryPrice.toFixed(2)} | ${c.exitPrice.toFixed(2)} | ${c.feesUsd.toFixed(2)} | ${c.resultBeforeFeesUsd.toFixed(2)} | ${c.resultAfterFeesUsd.toFixed(2)} | ${c.full ? "full" : "partial"}${c.stock ? ", stock" : ""} |`)
      : ["| - | | | | | | | | | | | | | | |"]));
  // collateral still posted at the end of our records, and requests to list: never silent
  md.push("", "## Perps open or unresolved", "",
    ...(r.perpsOpen.length || r.perpsNotes.length
      ? [...r.perpsOpen.map((o) => `- ${o.position.slice(0, 4)}…${o.position.slice(-4)} (${o.wallet}) trade ${o.trade}: ${o.posted} posted since ${o.since}, last seen in ${o.lastSig.slice(0, 8)}: ${o.status}`),
        ...r.perpsNotes.map((n) => `- ${n}`)]
      : ["- none"]));
  // trades whose coin paid in was exchanged at the open: three figures in GBP (the exchange, the trade after fees, the
  // total), each in whole pence, the total being the sum of the two pence figures shown, so they always add up. Each
  // figure is the gain or loss of the events' own journals (an event with no journal: its CGT rows), so the report, the
  // CSV and the journals agree
  const tradeKey = (position: string, trade: number) => `${position}|${trade}`;
  const pence = (x: number) => Math.sign(x) * Math.round(Math.abs(x) * 100);
  const gbp = (p: number) => (p / 100).toFixed(2);
  const gainOf = (pred: (m: MatchRow) => boolean) => rows.filter(pred).reduce((sm, m) => sm + m.gain, 0);
  const jPence = new Map(buildEventJournals(events, rows).map((j) => [j.eventId, j.gainPence]));
  const eventPence = (id: string) => jPence.get(id) ?? pence(gainOf((m) => m.eventId === id));
  const swapTrades = new Map<string, { first: SaleAtOpen; sold: string[]; salePence: number }>();
  for (const s of r.perpsSalesAtOpen) {
    const k = tradeKey(s.position, s.trade), t = swapTrades.get(k) ?? { first: s, sold: [], salePence: 0 };
    t.sold.push(`${s.sold} for ${s.bought}`);
    t.salePence += eventPence(s.eventId);
    swapTrades.set(k, t);
  }
  const fullClose = new Map<string, string>();
  for (const c of r.perpsCloses) if (c.full) fullClose.set(tradeKey(c.position, c.trade), c.eventId);
  /** the trade's own result after fees (all its closes, partial ones included), or null while it is still open */
  const tradePence = (k: string) => {
    if (!fullClose.has(k)) return null;
    const ids = new Set(r.perpsCloses.filter((c) => tradeKey(c.position, c.trade) === k).map((c) => c.eventId));
    return [...ids].reduce((sm, id) => sm + eventPence(id), 0);
  };
  md.push("", `## Perps trades where the coin paid in was exchanged at the open (${SALE_AT_OPEN_FLAG.replace("sale at open: ", "")})`, "",
    "When these trades were opened, the coin paid in was exchanged for a different coin, which the trade then held as security (collateral).",
    "That exchange is treated as a sale of the coin paid in, at the value of the coin received (accountant to confirm).",
    "Each trade shows, in GBP: the gain or loss on that exchange, the gain or loss on the trade itself after its fees, and the two added together.", "",
    "| Date opened | Wallet | Position | Coin exchanged at the open | Gain or loss on that exchange £ | Gain or loss on the trade, after fees £ | Total £ |", "|---|---|---|---|---:|---:|---:|",
    ...(swapTrades.size ? [...swapTrades].map(([k, t]) => {
      const tp = tradePence(k);
      return `| ${t.first.date} | ${t.first.wallet} | ${t.first.position.slice(0, 4)}…${t.first.position.slice(-4)} | ${t.sold.join("; ")} | ${gbp(t.salePence)} | ${tp === null ? "still open" : gbp(tp)} | ${tp === null ? "still open" : gbp(t.salePence + tp)} |`;
    }) : ["| - | | | none | | | |"]));
  // the day's tax total (CGT rows: every disposal that day, all coins), for each day one of these trades opened or closed
  const days = [...new Set([...r.perpsSalesAtOpen.map((s) => s.date), ...r.perpsCloses.filter((c) => swapTrades.has(tradeKey(c.position, c.trade))).map((c) => c.date)])].sort();
  if (days.length) md.push("", ...days.map((d) => `- Tax total for ${d} (every disposal that day, all coins): £${gbp(pence(gainOf((m) => m.date === d)))}`));
  // on the close that ends such a trade, the CSV carries the same three figures (blank on every other close)
  const three = (c: PoolResult["perpsCloses"][number]) => {
    const k = tradeKey(c.position, c.trade), t = swapTrades.get(k), tp = tradePence(k);
    if (!t || tp === null || fullClose.get(k) !== c.eventId) return ["", "", "", ""];
    return [gbp(t.salePence), gbp(tp), gbp(t.salePence + tp), SALE_AT_OPEN_FLAG];
  };
  const perpsCsv = ["date,wallet,signature,position,trade,market,side,collateral_coin,paid_in_coin,size_usd,entry_price,exit_price,fees_usd,result_before_fees_usd,result_after_fees_usd,full_close,note,coin_sale_at_open_gbp,perps_trade_after_fees_gbp,total_gbp,treatment",
    ...r.perpsCloses.map((c) => [c.date, c.wallet, c.signature, c.position, c.trade, csvSafe(c.market), c.side, csvSafe(c.collateralCoin), csvSafe(c.paidInCoin ?? ""), c.sizeUsd.toFixed(6), c.entryPrice.toFixed(6), c.exitPrice.toFixed(6),
      c.feesUsd.toFixed(6), c.resultBeforeFeesUsd.toFixed(6), c.resultAfterFeesUsd.toFixed(6), c.full ? "yes" : "no", c.note, ...three(c)].join(","))];
  md.push("", "## Pool vs holdings", "", ...check.map((c) => `- ${c.token}: pooled ${q(c.token, c.pooled)} vs held ${q(c.token, c.held)} - ${c.ok ? "OK" : "MISMATCH"}`));
  const inc = events.filter((e) => e.incomplete);
  md.push("", "## Incomplete: needs review (nothing booked; these and the events held with them get no Xero journal)", "",
    ...(inc.length ? inc.map((e) => `- **${e.date} ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id}: ${e.incomplete!.reason}** (tokens ${e.incomplete!.tokens.join(", ")})`) : ["- none"]));
  const others = [...held].filter(([id]) => !ev.get(id)?.incomplete);
  if (others.length) md.push("", "## Held with them", "", ...others.map(([id, why]) => { const e = ev.get(id)!; return `- ${e.date} ${e.kind} ${e.wallet} ${e.signature ? e.signature.slice(0, 8) : e.id}: ${why}`; }));
  md.push("", "## ERRORS", "", ...(errors.length ? errors.map((e) => `- **${e}**`) : ["- none"]));
  md.push("", "## Warnings", "", ...(warnings.length ? warnings.map((w) => `- ${w}`) : ["- none"]));
  return { md: md.join("\n") + "\n", csv: csv.join("\n") + "\n", perpsCsv: perpsCsv.join("\n") + "\n" };
}

/** The report (markdown lines) and its CSV (lines). */
export const reportMarkdown = (r: PoolResult, stamp = new Date().toISOString().slice(0, 16)) => renderReport(r, stamp).md.replace(/\n$/, "").split("\n");
export const reportCsv = (r: PoolResult) => renderReport(r, "").csv.replace(/\n$/, "").split("\n");

function main() {
  const db = openLedgerReadOnly();
  const r = runPool(db);
  db.close();
  const { md, csv, perpsCsv } = renderReport(r, new Date().toISOString().slice(0, 16));
  const out = path.join(ROOT, "data", "reports");
  fs.mkdirSync(out, { recursive: true });
  const day = ukDate(Math.floor(Date.now() / 1000));
  fs.writeFileSync(path.join(out, `cgt-${day}.md`), md);
  fs.writeFileSync(path.join(out, `cgt-${day}.csv`), csv);
  fs.writeFileSync(path.join(out, `perps-closes-${day}.csv`), perpsCsv);
  console.log(md);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error((e as Error).message); process.exit(2); }
}
