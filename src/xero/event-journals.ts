// Pure: pooled CGT events -> one DRAFT manual journal per event (TEST ORG ONLY). Integer pence; every journal balances.
//   acquisition leg     Dr <token> holdings at cost (market value, or recorded purchase cost)
//   disposal leg        Cr <token> holdings at the allowable cost matched by the CGT rules
//   balancing line      purchase from personal money -> Cr suspense (personal funds);
//                       anything else -> realised gain (Cr) / loss (Dr) on the gain/loss account
// Events that move nothing at cost (transfers, escrow, collateral, sub-penny fees) produce no journal.
import { NARRATION_RULES } from "../notice.js";
import { type MatchRow, type Token, TOKENS } from "../pool/cgt.js";
import type { Event } from "../pool/events.js";

export type Acct = "SOL_HOLD" | "USDC_HOLD" | "POL_HOLD" | "GAINLOSS" | "FUNDING";
export interface EvLine { pence: number; acct: Acct; description: string; option: string }
export interface EvJournal { ref: string; date: string; eventId: string; kind: string; wallet: string; narration: string; lines: EvLine[]; gainPence: number }

const HOLD: Record<Token, Acct> = { SOL: "SOL_HOLD", USDC: "USDC_HOLD", POL: "POL_HOLD" };
const p = (gbp: number) => Math.round(gbp * 100);

export function refForEvent(e: Event): string {
  return e.signature ? `[SOLX-${e.signature.slice(0, 12)}]` : `[SOLX-${e.id.replace(/^M-/, "M-").slice(0, 40)}]`;
}

export function buildEventJournals(events: Event[], rows: MatchRow[]): EvJournal[] {
  const costByDisp = new Map<string, number>(), gainByEvent = new Map<string, number>(), rulesByEvent = new Map<string, Set<string>>();
  for (const r of rows) {
    costByDisp.set(r.dispId, (costByDisp.get(r.dispId) ?? 0) + r.cost);
    gainByEvent.set(r.eventId, (gainByEvent.get(r.eventId) ?? 0) + r.gain);
    (rulesByEvent.get(r.eventId) ?? rulesByEvent.set(r.eventId, new Set()).get(r.eventId)!).add(r.rule);
  }
  const out: EvJournal[] = [];
  for (const e of events) {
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
    const bal = -lines.reduce((s, l) => s + l.pence, 0);
    const funded = e.kind === "manual_acquisition";
    if (bal) lines.push({ pence: bal, acct: funded ? "FUNDING" : "GAINLOSS", option: opt,
      description: funded ? "Paid from personal funds (fiat purchase)" : bal < 0 ? "Realised gain (CGT matched)" : "Realised loss (CGT matched)" });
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
export function diffJournal(j: EvJournal, demo: DemoLine[], codes: Record<Acct, string>): DiffRow[] {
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
export function remainingCorrection(diffs: DiffRow[], adjLines: DemoLine[], codes: Record<Acct, string>): Map<string, number> {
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
