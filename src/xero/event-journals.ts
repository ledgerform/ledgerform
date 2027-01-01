// Pure: pooled CGT events -> one DRAFT manual journal per event (TEST ORG ONLY). Integer pence; every journal balances.
//   acquisition leg     Dr <token> holdings at cost (market value, or recorded purchase cost)
//   disposal leg        Cr <token> holdings at the allowable cost matched by the CGT rules
//   balancing line      purchase from personal money -> Cr suspense (personal funds);
//                       anything else -> realised gain (Cr) / loss (Dr) on the gain/loss account
// Events that move nothing at cost (transfers, escrow, collateral, sub-penny fees) produce no journal.
import { NARRATION_RULES } from "../notice.js";
// Incomplete events, and the events held with them (pool/held.ts), produce no journal until resolved.
import { type MatchRow, type Token, TOKENS } from "../pool/cgt.js";
import type { Event } from "../pool/events.js";
import { heldEvents } from "../pool/held.js";

export type Acct = "SOL_HOLD" | "USDC_HOLD" | "POL_HOLD" | "BTC_HOLD" | "ETH_HOLD" | "USDT_HOLD" | "GAINLOSS" | "FUNDING";
export interface EvLine { pence: number; acct: Acct; description: string; option: string }
export interface EvJournal { ref: string; date: string; eventId: string; kind: string; wallet: string; narration: string; lines: EvLine[]; gainPence: number }

/** The holding accounts of BTC, ETH and USDT (created in Xero when a journal first uses one). */
export type NewHold = "BTC_HOLD" | "ETH_HOLD" | "USDT_HOLD";
/** Account codes found in Xero: every account but the new coins' holding accounts, which may not exist yet. */
export type Codes = Record<Exclude<Acct, NewHold>, string> & Partial<Record<NewHold, string>>;
export const HOLD: Record<Token, Acct> ={ SOL: "SOL_HOLD", USDC: "USDC_HOLD", POL: "POL_HOLD", BTC: "BTC_HOLD", ETH: "ETH_HOLD", USDT: "USDT_HOLD" };
const p = (gbp: number) => Math.round(gbp * 100);

export function refForEvent(e: Event): string {
  return e.signature ? `[SOLX-${e.signature.slice(0, 12)}]` : `[SOLX-${e.id.replace(/^M-/, "M-").slice(0, 40)}]`;
}

export { heldEvents };

/** Every held event with its Xero reference. A held event whose journal is ALREADY in Xero is listed
 *  "IN XERO, NOW HELD: needs review": it is never changed or corrected automatically (held events are not in the build,
 *  so the changed check and any correction skip them) and is never skipped silently. */
export function xeroHeld(events: Event[], existingRefs: Set<string>): { ref: string; eventId: string; why: string; status: string }[] {
  const held = heldEvents(events);
  return events.filter((e) => held.has(e.id)).map((e) => {
    const ref = refForEvent(e);
    return { ref, eventId: e.id, why: held.get(e.id)!, status: existingRefs.has(ref) ? "IN XERO, NOW HELD: needs review" : "HELD" };
  });
}

export interface AdjInXero { ref: string; narration: string; lines: DemoLine[] }
export interface XeroPlan {
  todo: EvJournal[]; correction: EvJournal | null; refusal: string | null; remaining: Map<string, number>;
  /** one line for the changed check; never "none" while a net correction is shown */
  line: string; parked: string[];
}

/** What a run would write, and the changed check (pure). Rules:
 *  - held events are not in `journals`; one already in Xero is listed IN XERO, NOW HELD and never changed;
 *  - an existing [SOLX-ADJ-…] that covers a journal not in the build (held) is PARKED: left out of the net, never reversed;
 *  - --adjust is REFUSED while anything is held, incomplete or IN XERO, NOW HELD, and whenever the correction would
 *    reverse (or go beyond undoing) part of an existing ADJ; refused = nothing at all is written. */
export function planXero(i: { journals: EvJournal[]; existingRefs: Set<string>; changed: { ref: string; rows: DiffRow[] }[]; adj: AdjInXero[];
  held: { ref: string; eventId: string; why: string; status: string }[]; codes: Codes; adjust: boolean; today: string; reason: string;
  waiting?: { ref: string; eventId: string; why: string }[] }): XeroPlan {
  const buildRefs = new Set(i.journals.map((j) => j.ref));
  const covers = (a: AdjInXero) => [...a.narration.matchAll(/\[SOLX-(?!ADJ-)[^\]]+\]/g)].map((m) => m[0]);
  const parked = i.adj.filter((a) => covers(a).some((r) => !buildRefs.has(r))).map((a) => a.ref);
  const live = i.adj.filter((a) => !parked.includes(a.ref));
  const diffs = i.changed.flatMap((c) => c.rows);
  const remaining = remainingCorrection(diffs, live.flatMap((a) => a.lines), i.codes);
  // a correction may only close what the current build differs by: never flip or exceed it (that would reverse an ADJ)
  const net = new Map<string, number>();
  for (const d of diffs) net.set(`${d.acct}|${d.option}`, (net.get(`${d.acct}|${d.option}`) ?? 0) + (d.want - d.have));
  const reverses = [...remaining].filter(([k, v]) => { const n = net.get(k) ?? 0; return Math.sign(v) !== Math.sign(n) || Math.abs(v) > Math.abs(n); }).map(([k]) => k);
  const g = (pence: number) => (pence / 100).toFixed(2);
  const inXero = i.held.filter((h) => h.status !== "HELD"), incomplete = i.held.filter((h) => h.why.startsWith("incomplete"));
  const parts: string[] = [];
  if (inXero.length) parts.push(`not complete: ${inXero.length} journal(s) IN XERO, NOW HELD: needs review (${inXero.map((h) => h.ref).join(", ")})`);
  if (parked.length) parts.push(`${parked.join(", ")} parked (covers a held journal; not reversed)`);
  if (reverses.length) parts.push(`net correction ${[...remaining].map(([k, v]) => `${k} ${g(v)}`).join(", ")} would reverse part of ${live.map((a) => a.ref).join(", ") || "an existing correction"}: needs review`);
  else if (remaining.size) parts.push(`${i.changed.length} journal(s) differ; net correction still needed: ${[...remaining].map(([k, v]) => `${k} ${g(v)}`).join(", ")}`);
  else if (i.changed.length) parts.push(`${i.changed.length} journal(s) differ; net covered by ${live.map((a) => a.ref).join(", ") || "existing corrections"}`);
  else if (!parts.length) parts.push("none changed");
  const line = `Changed check: ${parts.join("; ")}`;
  let refusal: string | null = null;
  if (i.adjust && i.held.length) refusal = `REFUSED: --adjust while ${i.held.length} event(s) held (${incomplete.length} incomplete, ${inXero.length} IN XERO, NOW HELD: needs review). Resolve them first; nothing written.`;
  else if (i.adjust && reverses.length) refusal = `REFUSED: --adjust (correction) would reverse part of ${live.map((a) => a.ref).join(", ")} (${reverses.join(", ")}): needs review; nothing written.`;
  const correction = i.adjust && !refusal ? adjustmentJournal(i.today, remaining, i.changed.map((c) => c.ref), i.reason) : null;
  // a sale-at-open journal waiting for a correction of its trade's close is not written (see waitingForCorrection)
  const waits = new Set((i.waiting ?? []).map((w) => w.ref));
  const todo = i.adjust ? (correction ? [correction] : []) : i.journals.filter((j) => !i.existingRefs.has(j.ref) && !waits.has(j.ref));
  return { todo, correction, refusal, remaining: reverses.length || refusal ? new Map() : remaining, line, parked };
}

/** The status lines the dry run prints (and dryrun-notify.ts reads): one per held event, the PROVISIONAL reason, and the
 *  changed check. Pure, so the notifier's tests use exactly these lines. */
export function reportLines(i: { plan: XeroPlan; held: { ref: string; eventId: string; why: string; status: string }[]; provisional: string | null; haveCodes: boolean;
  waiting?: { ref: string; eventId: string; why: string }[] }): string[] {
  return [
    ...i.held.map((h) => `  ${h.status}: ${h.ref} (${h.eventId}): ${h.why}`),
    ...(i.waiting ?? []).map((w) => `  WAITING: ${w.ref} (${w.eventId}): ${w.why}`),
    ...(i.provisional ? [`  PROVISIONAL: ${i.provisional}`] : []),
    i.haveCodes ? i.plan.line : "Changed check: not run (accounts missing in Xero).",
  ];
}

export function buildEventJournals(events: Event[], rows: MatchRow[]): EvJournal[] {
  const costByDisp = new Map<string, number>(), gainByEvent = new Map<string, number>(), rulesByEvent = new Map<string, Set<string>>();
  for (const r of rows) {
    costByDisp.set(r.dispId, (costByDisp.get(r.dispId) ?? 0) + r.cost);
    gainByEvent.set(r.eventId, (gainByEvent.get(r.eventId) ?? 0) + r.gain);
    (rulesByEvent.get(r.eventId) ?? rulesByEvent.set(r.eventId, new Set()).get(r.eventId)!).add(r.rule);
  }
  const out: EvJournal[] = [];
  const held = heldEvents(events);
  for (const e of events) {
    if (held.has(e.id)) continue;
    const opt = e.wallet;
    const lines: EvLine[] = [];
    const desc = (t: Token, side: string) => `${side} ${t} at ${side === "Acquired" ? "cost" : "pooled cost"} (${e.kind})`;
    for (const t of TOKENS) {
      const acq = e.acqs.filter((a) => a.token === t).reduce((s, a) => s + a.cost, 0);
      const dis = e.disps.filter((d) => d.token === t).reduce((s, d) => s + (costByDisp.get(d.id) ?? 0), 0);
      if (p(acq)) lines.push({ pence: p(acq), acct: HOLD[t], description: desc(t, "Acquired"), option: opt });
      if (p(dis)) lines.push({ pence: -p(dis), acct: HOLD[t], description: desc(t, "Disposed"), option: opt });
    }
    if (!lines.length) continue;
    // an entry marked as a sale for pounds (manual kind "sale_gbp", e.g. coins sold for pounds on a payment app): the pounds received go to
    // personal funds, so only the gain or loss goes to the gain/loss account, as the CGT rows say. A plain manual
    // disposal is booked as before.
    if (e.kind === "manual_sale_gbp") {
      const pr = p(e.disps.reduce((s, d) => s + d.proceeds, 0));
      if (pr) lines.push({ pence: pr, acct: "FUNDING", description: "Received into personal funds (sale for pounds)", option: opt });
    }
    const bal = -lines.reduce((s, l) => s + l.pence, 0);
    // a small unrequested receipt is not a disposal: its other side goes with personal funds, not the gain/loss account,
    // so the gain/loss account keeps matching the CGT rows (accountant to confirm)
    const funded = e.kind === "manual_acquisition" || e.kind === "small_receipt";
    if (bal) lines.push({ pence: bal, acct: funded ? "FUNDING" : "GAINLOSS", option: opt,
      description: e.kind === "small_receipt" ? "Unrequested receipt at market value (not a purchase)" : funded ? "Paid from personal funds (fiat purchase)"
        : bal < 0 ? "Realised gain (CGT matched)" : "Realised loss (CGT matched)" });
    if (lines.length < 2) continue;
    if (lines.reduce((s, l) => s + l.pence, 0) !== 0) throw new Error(`internal: ${e.id} does not balance`);
    const ref = refForEvent(e);
    const gain = gainByEvent.get(e.id) ?? 0;
    const rules = [...(rulesByEvent.get(e.id) ?? [])].join("/");
    const sig = e.signature ? ` tx ${e.signature.slice(0, 8)}…${e.signature.slice(-6)}` : "";
    out.push({ ref, date: e.date, eventId: e.id, kind: e.kind, wallet: e.wallet, lines, gainPence: funded ? 0 : -bal,
      narration: `${ref} ${NARRATION_RULES}. TEST ORG ONLY. ${e.kind} ${e.wallet}${sig}. ${e.note}.${rules ? ` CGT matched: ${rules}, gain/loss £${gain.toFixed(2)}.` : ""}`.slice(0, 500) });
  }
  return out;
}

// ---- "changed" check and correcting journal (pure) ----
export interface DemoLine { code: string; pence: number; option: string }
export interface DiffRow { acct: Acct; option: string; have: number; want: number }
const key = (acct: string, option: string) => `${acct}|${option}`;

/** Per account + tracking option: what Demo holds (have) vs the current build (want), only where they differ. */
export function diffJournal(j: EvJournal, demo: DemoLine[], codes: Codes): DiffRow[] {
  const have = new Map<string, number>(), want = new Map<string, number>();
  const acctOf = new Map(Object.entries(codes).map(([a, c]) => [c, a as Acct]));
  for (const d of demo) { const a = acctOf.get(d.code); if (a) have.set(key(a, d.option), (have.get(key(a, d.option)) ?? 0) + d.pence); }
  for (const l of j.lines) want.set(key(l.acct, l.option), (want.get(key(l.acct, l.option)) ?? 0) + l.pence);
  const out: DiffRow[] = [];
  for (const k of new Set([...have.keys(), ...want.keys()])) {
    const [acct, option] = k.split("|") as [Acct, string];
    const h = have.get(k) ?? 0, w = want.get(k) ?? 0;
    if (h !== w) out.push({ acct, option, have: h, want: w });
  }
  return out.sort((a, b) => key(a.acct, a.option).localeCompare(key(b.acct, b.option)));
}

/** Net correction still needed per account + option, after any correcting journals already in Demo. */
export function remainingCorrection(diffs: DiffRow[], adjLines: DemoLine[], codes: Codes): Map<string, number> {
  const net = new Map<string, number>();
  for (const d of diffs) net.set(key(d.acct, d.option), (net.get(key(d.acct, d.option)) ?? 0) + (d.want - d.have));
  const acctOf = new Map(Object.entries(codes).map(([a, c]) => [c, a as Acct]));
  for (const l of adjLines) { const a = acctOf.get(l.code); if (a) net.set(key(a, l.option), (net.get(key(a, l.option)) ?? 0) - l.pence); }
  for (const [k, v] of net) if (v === 0) net.delete(k);
  return net;
}

export function adjustmentJournal(date: string, remaining: Map<string, number>, refs: string[], reason: string): EvJournal | null {
  if (!remaining.size) return null;
  const lines: EvLine[] = [...remaining].sort(([a], [b]) => a.localeCompare(b)).map(([k, pence]) => {
    const [acct, option] = k.split("|") as [Acct, string];
    return { pence, acct, option, description: `Correction (${reason})` };
  });
  if (lines.reduce((s, l) => s + l.pence, 0) !== 0) throw new Error("internal: correction does not balance");
  const ref = `[SOLX-ADJ-${date.replace(/-/g, "")}]`;
  return { ref, date, eventId: ref, kind: "correction", wallet: "MIXED", lines, gainPence: 0,
    narration: `${ref} ${NARRATION_RULES}. TEST ORG ONLY. Correction of ${refs.join(", ")}: ${reason}.`.slice(0, 500) };
}

/** A [SOLX-…] manual journal as read from Xero: its status, narration and lines (null = lines not read). */
export interface XeroJournal { ref: string; status: string; narration: string; lines: DemoLine[] | null }

/** Sale-at-open journals that must wait. The trade's close (any of its closes) is already in Xero, posted under the
 *  old treatment (that close disposed of the coin paid in): writing the open's journal as well would dispose of that
 *  coin twice. It waits, "needs a correction first", until what Xero holds for that close equals the build in amount
 *  for every account and wallet (tracking option):
 *    the close as it stands in Xero + every live correction ([SOLX-ADJ-…]) naming it  =  the close in the build.
 *  A correction that names other journals too brings them in: then all of them in Xero + those corrections must equal
 *  all of them in the build. Merely naming the close is not enough; a voided or deleted journal counts for nothing; a
 *  journal whose lines were not read (or no account codes) keeps the open waiting. An open whose own journal is
 *  already in Xero is not listed (nothing new would be written). Pure. */
export function waitingForCorrection(i: { events: Event[]; sales: { eventId: string; position: string; trade: number }[];
  closes: { eventId: string; position: string; trade: number }[]; journals: EvJournal[]; xero: XeroJournal[]; codes: Codes | null }): { ref: string; eventId: string; why: string }[] {
  const live = i.xero.filter((x) => x.status !== "DELETED" && x.status !== "VOIDED");
  const inXero = new Map(live.map((x) => [x.ref, x]));
  const adjs = live.filter((x) => x.ref.startsWith("[SOLX-ADJ-"));
  const named = (a: XeroJournal) => [...a.narration.matchAll(/\[SOLX-(?!ADJ-)[^\]]+\]/g)].map((m) => m[0]);
  const build = new Map(i.journals.map((j) => [j.ref, j]));
  const acctOf = new Map(Object.entries(i.codes ?? {}).map(([a, c]) => [c, a as Acct]));
  /** null when Xero holds exactly the build for this close; otherwise why not */
  const outBy = (closeRef: string): string | null => {
    if (!i.codes) return "not checked (account codes missing)";
    const group = new Set([closeRef]), using: XeroJournal[] = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const a of adjs) if (!using.includes(a) && named(a).some((r) => group.has(r))) {
        using.push(a);
        for (const r of named(a)) if (!group.has(r)) { group.add(r); grew = true; }
        grew = true;
      }
    }
    const k = (acct: string, opt: string) => `${acct}|${opt}`, net = new Map<string, number>();
    const unread = [...group, ...using.map((a) => a.ref)].filter((r) => inXero.has(r) && !inXero.get(r)!.lines);
    if (unread.length) return `not checked (lines of ${unread.join(", ")} not read)`;
    for (const r of group) for (const l of build.get(r)?.lines ?? []) net.set(k(l.acct, l.option), (net.get(k(l.acct, l.option)) ?? 0) + l.pence);
    for (const x of [...[...group].map((r) => inXero.get(r)).filter((x): x is XeroJournal => !!x), ...using])
      for (const l of x.lines!) {
        const a = acctOf.get(l.code) ?? `code ${l.code}`;
        net.set(k(a, l.option), (net.get(k(a, l.option)) ?? 0) - l.pence);
      }
    const off = [...net].filter(([, p]) => p !== 0).sort(([a], [b]) => a.localeCompare(b));
    if (!off.length) return null;
    const with_ = using.length ? ` with ${using.map((a) => a.ref).join(", ")}` : "";
    return `in Xero${with_} it still differs from the build by ${off.map(([key, p]) => `${key.replace("|", "/")} ${(p / 100).toFixed(2)}`).join(", ")}`;
  };
  const byId = new Map(i.events.map((e) => [e.id, e]));
  const out: { ref: string; eventId: string; why: string }[] = [];
  for (const s of i.sales) {
    const e = byId.get(s.eventId);
    if (!e || out.some((w) => w.eventId === e.id)) continue;
    const ref = refForEvent(e);
    if (inXero.has(ref)) continue;
    const closeRefs = [...new Set(i.closes.filter((c) => c.position === s.position && c.trade === s.trade)
      .map((c) => byId.get(c.eventId)).filter((c): c is Event => !!c).map(refForEvent))].filter((r) => inXero.has(r));
    const pending = closeRefs.map((r) => [r, outBy(r)] as const).filter(([, why]) => why !== null);
    if (pending.length) out.push({ ref, eventId: e.id,
      why: `needs a correction first: the trade's close ${pending.map(([r, why]) => `${r} is already in Xero under the old treatment (${why})`).join("; ")}; this journal would count the coin paid in twice` });
  }
  return out;
}
