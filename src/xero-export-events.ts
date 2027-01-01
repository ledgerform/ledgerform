// Per-event DRAFT manual journals with UK-pooled costs -> Xero TEST ORG ONLY (same allow list as xero-export).
// Never posts, updates or deletes. Idempotent: an existing journal whose narration starts with the event's "[SOLX-…]"
// reference (tx signature, or the manual entry id) is skipped.
//   node dist/xero-export-events.js [--commit] [--adjust "reason"]
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { openLedgerReadOnly, runPool } from "./pool.js";
import { chainCheck } from "./ledger/reconcile.js";
import { commitRefusal } from "./xero/gate.js";
import { trackingOptions } from "./xero/tracking.js";
import { INDIVIDUALS_NOTICE } from "./notice.js";
import { checkOrg, getToken, loadEnv, validation, XeroClient } from "./xero/client.js";
import { type Acct, type AdjInXero, buildEventJournals, type DemoLine, diffJournal, type DiffRow, type EvJournal, planXero, reportLines, waitingForCorrection, xeroHeld } from "./xero/event-journals.js";

// The ONLY organisations this tool may write to. Keep it to Xero demo/test organisations.
export const ALLOW = [{ name: "Demo Company (UK)", demo: true }] as const;

export const ACCOUNTS: Record<Exclude<Acct, "FUNDING">, { name: string; code: string; type: string }> = {
  SOL_HOLD: { name: "SOL holdings (test)", code: "SOLHT", type: "CURRENT" },
  USDC_HOLD: { name: "USDC holdings (test)", code: "USDCHT", type: "CURRENT" },
  POL_HOLD: { name: "POL holdings (test)", code: "POLHT", type: "CURRENT" },
  // BTC, ETH and USDT: each holding account is created only when a journal to be written uses it
  BTC_HOLD: { name: "BTC holdings (test)", code: "BTCHT", type: "CURRENT" },
  ETH_HOLD: { name: "ETH holdings (test)", code: "ETHHT", type: "CURRENT" },
  USDT_HOLD: { name: "USDT holdings (test)", code: "USDTHT", type: "CURRENT" },
  GAINLOSS: { name: "Crypto disposals gain/loss (test)", code: "SOLGT", type: "OTHERINCOME" },
};
/** The tracking category; its options are built from your own wallet labels (xero/tracking.ts). */
const TRACKING = { name: "SOL wallet" };
const gbp = (pence: number) => (pence / 100).toFixed(2);

/** The first lines the export prints. */
export function screenHeader(commit: boolean, events: number, journals: number): string[] {
  return [INDIVIDUALS_NOTICE, `Mode: ${commit ? "COMMIT (DRAFT journals only)" : "DRY RUN (reads Xero, writes nothing)"}   events ${events} -> journals ${journals}`];
}

async function main(): Promise<number> {
  const commit = process.argv.includes("--commit");
  const ro = openLedgerReadOnly();
  const pool = runPool(ro);
  const chain = chainCheck(ro);
  const labels = (ro.prepare("SELECT label FROM wallets").all() as { label: string }[]).map((w) => w.label);
  ro.close();
  const journals = buildEventJournals(pool.events, pool.rows);
  for (const l of screenHeader(commit, pool.events.length, journals.length)) console.log(l);
  if (pool.warnings.length) for (const w of pool.warnings) console.log(`  warning: ${w}`);
  for (const a of pool.accepted) console.log(`  accepted: ${a}`);   // shown, but not a warning
  for (const a of pool.noEffect) console.log(`  ${a}`);             // listed: no effect on us, nothing booked
  for (const c of pool.check) console.log(`  pool vs holdings ${c.token}: ${c.ok ? "OK" : `MISMATCH diff ${c.diff}`}`);
  if (pool.errors.length) for (const e of pool.errors) console.log(`  ERROR: ${e}`);
  // the basic gate: checked before Xero is contacted; a dry run shows it, a --commit stops on it
  const gate = commitRefusal(pool, chain);
  console.log(`  commit gate: ${gate ?? `passes (pool matches holdings; ${chain.reason}; no untied errors)`}`);
  if (commit && gate) return 1;
  console.log(`  P&L by wallet 2026/27: ${[...pool.pnl.crypto].map(([w, v]) => `${w} £${v.toFixed(2)}`).join(", ") || "none"}${[...pool.pnl.stocks].map(([w, v]) => `; ${w} stock perps £${v.toFixed(2)} (non-crypto derivative: separate treatment, adviser to confirm)`).join("")}`);

  const env = loadEnv();
  const xero = new XeroClient();
  const tk = await getToken(env, { tenantHint: ALLOW[0].name, allowBrowser: false });
  if (!tk.token) { console.log(`ABORT: no Xero token (${tk.how}: ${tk.error}). Nothing was written.`); return 2; }
  xero.token = tk.token;
  const conns = await xero.call("GET", "https://api.xero.com/connections");
  const names: string[] = Array.isArray(conns.data) ? conns.data.map((c: { tenantName: string }) => c.tenantName) : [];
  if (conns.status === 200 && names.length === 1) xero.tenantId = conns.data[0].tenantId;
  const org = xero.tenantId ? (await xero.call("GET", "/Organisation")).data?.Organisations?.[0] : undefined;
  const refusal = conns.status !== 200 ? `GET /connections HTTP ${conns.status}` : checkOrg(names, org, ALLOW);
  if (refusal) { console.log(`ABORT before any write: ${refusal}. Nothing was written.`); return 2; }
  console.log(`Org: ${org.Name} (IsDemoCompany=${org.IsDemoCompany}) - on the allow list`);

  // existing [SOLX-…] journals
  const existing = new Map<string, string>(), narration = new Map<string, string>();
  for (let page = 1; page < 50; page++) {
    const r = await xero.call("GET", `/ManualJournals?page=${page}`);
    if (r.status !== 200) { console.log(`ABORT: GET /ManualJournals HTTP ${r.status}`); return 2; }
    const mjs: { Narration?: string; ManualJournalID: string; Status: string }[] = r.data.ManualJournals ?? [];
    for (const m of mjs) {
      const ref = m.Narration?.match(/^\[SOLX-[^\]]+\]/)?.[0];
      if (ref && m.Status !== "DELETED" && m.Status !== "VOIDED") { existing.set(ref, m.ManualJournalID); narration.set(ref, m.Narration ?? ""); }
    }
    if (mjs.length < 100) break;
  }
  // held events: no new journal, and one already in Xero is listed for review - never changed, never skipped silently
  const held = xeroHeld(pool.events, new Set(existing.keys()));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const accounts: any[] = (await xero.call("GET", "/Accounts")).data?.Accounts ?? [];
  const code: Partial<Record<Acct, string>> = {};
  for (const [k, a] of Object.entries(ACCOUNTS)) { const f = accounts.find((x) => x.Name === a.name && x.Status === "ACTIVE"); if (f) code[k as Acct] = f.Code; }
  code.FUNDING = accounts.find((a) => /suspense/i.test(a.Name) && a.Status === "ACTIVE")?.Code;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cat: any = ((await xero.call("GET", "/TrackingCategories")).data?.TrackingCategories ?? []).find((t: { Name: string }) => t.Name === TRACKING.name);
  console.log(`Mapping: SOL holdings ${code.SOL_HOLD ?? "MISSING (create SOLHT)"}, USDC holdings ${code.USDC_HOLD ?? "MISSING (create USDCHT)"}, gain/loss ${code.GAINLOSS ?? "MISSING (create SOLGT)"}, personal funds ${code.FUNDING ?? "MISSING"}; tracking "${TRACKING.name}" ${cat ? JSON.stringify(cat.Options.map((o: { Name: string }) => o.Name)) : "MISSING"}`);
  if (!code.FUNDING) { console.log("ABORT: no suspense account"); return 2; }

  // "changed" check: existing journals vs the current build, per account + tracking option. The lines read here are
  // kept: they decide whether a sale-at-open journal may be written (below)
  const changed: { ref: string; rows: DiffRow[] }[] = [];
  const adj: AdjInXero[] = [];
  const xeroLines = new Map<string, DemoLine[]>();
  const haveCodes = (["SOL_HOLD", "USDC_HOLD", "GAINLOSS", "FUNDING"] as Acct[]).every((a) => code[a]);
  if (haveCodes) {
    const demoLines = async (id: string): Promise<DemoLine[]> => {
      const mj = (await xero.call("GET", `/ManualJournals/${id}`)).data?.ManualJournals?.[0];
      return (mj?.JournalLines ?? []).map((l: { AccountCode: string; LineAmount: number; Tracking?: { Option: string }[] }) =>
        ({ code: l.AccountCode, pence: Math.round(l.LineAmount * 100), option: l.Tracking?.[0]?.Option ?? "" }));
    };
    for (const j of journals) {
      const id = existing.get(j.ref);
      if (!id) continue;
      const lines = await demoLines(id);
      xeroLines.set(j.ref, lines);
      const rows = diffJournal(j, lines, code as Record<Acct, string>);
      if (rows.length) changed.push({ ref: j.ref, rows });
    }
    for (const [ref, id] of existing) if (ref.startsWith("[SOLX-ADJ-")) {
      const lines = await demoLines(id);
      xeroLines.set(ref, lines);
      adj.push({ ref, narration: narration.get(ref) ?? "", lines });
    }
    for (const c of changed) console.log(`CHANGED ${c.ref}: ${c.rows.map((r) => `${code[r.acct]}/${r.option} Demo ${gbp(r.have)} -> build ${gbp(r.want)}`).join("; ")}`);
  }
  // a sale-at-open journal whose trade's close is already in Xero waits ("needs a correction first") until that close,
  // plus the corrections naming it, equals the build for every account and wallet (a journal whose lines were not
  // read, e.g. accounts missing, keeps it waiting)
  const waiting = waitingForCorrection({ events: pool.events, sales: pool.perpsSalesAtOpen, closes: pool.perpsCloses, journals,
    xero: [...existing.keys()].map((ref) => ({ ref, status: "ACTIVE", narration: narration.get(ref) ?? "", lines: xeroLines.get(ref) ?? null })),
    codes: haveCodes ? code as Record<Acct, string> : null });
  const waits = new Set(waiting.map((w) => w.ref));

  console.log("\ndate        ref                         kind                   wallet     lines  debits £   gain/loss £  state");
  const todo: EvJournal[] = [];
  for (const j of journals) {
    const deb = j.lines.filter((l) => l.pence > 0).reduce((s, l) => s + l.pence, 0);
    const st = existing.has(j.ref) ? "exists - skip" : waits.has(j.ref) ? "waiting - needs a correction first" : "new";
    console.log(`${j.date}  ${j.ref.padEnd(26)}  ${j.kind.padEnd(21)}  ${j.wallet.padEnd(9)}  ${String(j.lines.length).padStart(5)}  ${gbp(deb).padStart(8)}  ${gbp(-j.gainPence).padStart(11)}  ${st}`);
    if (!existing.has(j.ref) && !waits.has(j.ref)) todo.push(j);
  }
  const tot = (a: Acct) => journals.flatMap((j) => j.lines).filter((l) => l.acct === a).reduce((s, l) => s + l.pence, 0);
  console.log(`Totals over all journals: SOL holdings ${gbp(tot("SOL_HOLD"))}, USDC holdings ${gbp(tot("USDC_HOLD"))}, gain/loss ${gbp(tot("GAINLOSS"))} (Dr+ = loss), personal funds ${gbp(tot("FUNDING"))}`);
  for (const pl of pool.pools) console.log(`  pool ${pl.token}: cost £${pl.cost.toFixed(2)} (holdings account should equal this, within line rounding)`);
  console.log(`To create: ${todo.length}; already in Xero: ${journals.length - todo.length - waiting.length}${waiting.length ? `; waiting (needs a correction first): ${waiting.length}` : ""}`);
  const adjusting = commit && process.argv.includes("--adjust");
  const reasonArg = process.argv[process.argv.indexOf("--adjust") + 1] ?? "";
  const plan = planXero({ journals, existingRefs: new Set(existing.keys()), changed, adj, held, waiting, codes: code as Record<Acct, string>, adjust: adjusting,
    today: new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" }),
    reason: reasonArg.startsWith("--") || !reasonArg ? "amounts changed after posting" : reasonArg });
  for (const l of reportLines({ plan, held, waiting, provisional: pool.provisional, haveCodes })) console.log(l);
  if (!commit) { console.log("Dry run only. Re-run with --commit to create DRAFT journals."); return 0; }
  let skippedExisting = journals.length - todo.length - waiting.length;
  if (adjusting) {
    // refused (anything held / incomplete / IN XERO, NOW HELD, or it would reverse an existing ADJ): nothing is written
    if (!haveCodes) { console.log("REFUSED: --adjust without the accounts in Xero; nothing written."); return 1; }
    if (plan.refusal) { console.log(plan.refusal); return 1; }
    const adjJ = plan.correction;
    if (!adjJ) { console.log("No correction needed."); return 0; }
    if (existing.has(adjJ.ref)) { console.log(`ABORT: ${adjJ.ref} already exists; not creating a second correction today.`); return 1; }
    skippedExisting = journals.length; todo.length = 0; todo.push(adjJ);
    console.log(`Correction: ${adjJ.ref} ${adjJ.lines.map((l) => `${code[l.acct]}/${l.option} ${gbp(l.pence)}`).join(", ")}`);
  }

  const used = new Set(todo.flatMap((j) => j.lines.map((l) => l.acct)));
  for (const k of ["SOL_HOLD", "USDC_HOLD", "POL_HOLD", "GAINLOSS", "BTC_HOLD", "ETH_HOLD", "USDT_HOLD"] as const) {
    if (code[k] || (["BTC_HOLD", "ETH_HOLD", "USDT_HOLD"].includes(k) && !used.has(k))) continue;
    const a = ACCOUNTS[k];
    let c = a.code;
    for (let n = 2; accounts.some((x) => x.Code === c); n++) c = `${a.code}${n}`;
    const r = await xero.call("PUT", "/Accounts", { json: { Code: c, Name: a.name, Type: a.type, TaxType: "NONE", Description: "SOL ledger UK pooling test" } });
    if (r.status !== 200) { console.log(`ABORT: create account ${a.name}: ${validation(r.data)}`); return 1; }
    code[k] = c; console.log(`created account ${c} "${a.name}"`);
  }
  if (!cat) {
    const r = await xero.call("PUT", "/TrackingCategories", { json: { Name: TRACKING.name } });
    cat = r.data?.TrackingCategories?.[0];
    if (!cat) { console.log(`ABORT: tracking category: ${validation(r.data)}`); return 1; }
    cat.Options = cat.Options ?? [];
  }
  for (const opt of trackingOptions(labels, todo)) {
    if (cat.Options.some((x: { Name: string }) => x.Name === opt)) continue;
    const r = await xero.call("PUT", `/TrackingCategories/${cat.TrackingCategoryID}/Options`, { json: { Name: opt } });
    if (r.status !== 200) { console.log(`ABORT: tracking option ${opt}: ${validation(r.data)}`); return 1; }
    console.log(`created tracking option "${opt}"`);
  }
  let created = 0, verified = 0, failed = 0;
  const pen = (x: number) => Math.round(x * 100);
  for (const j of todo) {
    const r = await xero.call("PUT", "/ManualJournals", { json: { ManualJournals: [{
      Narration: j.narration, Status: "DRAFT", Date: j.date, LineAmountTypes: "NoTax", ShowOnCashBasisReports: false,
      JournalLines: j.lines.map((l) => ({ LineAmount: l.pence / 100, AccountCode: code[l.acct], Description: l.description, Tracking: [{ Name: TRACKING.name, Option: l.option }] })),
    }] } });
    const id: string | undefined = r.data?.ManualJournals?.[0]?.ManualJournalID;
    if (r.status !== 200 || !id) { failed++; console.log(`FAIL ${j.ref}: HTTP ${r.status} ${validation(r.data)}`); continue; }
    created++;
    const back = (await xero.call("GET", `/ManualJournals/${id}`)).data?.ManualJournals?.[0];
    const bl: { LineAmount: number; AccountCode: string }[] = back?.JournalLines ?? [];
    const ok = back?.Status === "DRAFT" && bl.length === j.lines.length &&
      j.lines.every((l) => bl.filter((b) => b.AccountCode === code[l.acct]).reduce((s, b) => s + pen(b.LineAmount), 0) ===
        j.lines.filter((x) => x.acct === l.acct).reduce((s, x) => s + x.pence, 0));
    if (ok) verified++;
    console.log(`${ok ? "OK  " : "DIFF"} ${j.date} ${j.ref} -> ${id} DRAFT, ${bl.length} lines`);
  }
  console.log(`Done: ${created} created (${verified} read back to the penny), ${failed} failed, ${skippedExisting} skipped as existing.`);
  return failed || verified !== created ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error(`fatal: ${(e as Error).message}`); process.exit(2); });
}
