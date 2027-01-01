// Which events must wait while an event is incomplete (part of it could not be valued, so nothing was booked for it).
// Pure. An incomplete event changes the pools of every token it moved, and the UK matching rules reach both ways:
//  - every LATER event in one of those tokens (its pooled cost is not right until the incomplete event is resolved);
//  - every EARLIER disposal of one of those tokens on the same UK day (same-day rule) or in the 30 days before it
//    (30-day rule: a disposal is matched with acquisitions in the 30 days after it).
// Held events get no Xero journal, and every total they feed is marked PROVISIONAL.
import type { Event } from "./events.js";

const DAY_MS = 86_400_000;
const name = (e: Event) => (e.signature ? e.signature.slice(0, 8) : e.id);
const tokensOf = (e: Event) => new Set<string>(e.incomplete ? e.incomplete.tokens : [...e.acqs.map((a) => a.token), ...e.disps.map((d) => d.token)]);
const daysBefore = (later: string, earlier: string) => (Date.parse(later) - Date.parse(earlier)) / DAY_MS;

/** event id -> why it is held. */
export function heldEvents(events: Event[]): Map<string, string> {
  const held = new Map<string, string>();
  const inc = events.map((e, i) => ({ e, i })).filter(({ e }) => e.incomplete);
  for (const { e } of inc) held.set(e.id, `incomplete: needs review - ${e.incomplete!.reason}`);
  events.forEach((x, xi) => {
    if (held.has(x.id)) return;
    for (const { e, i } of inc) {
      const toks = new Set(e.incomplete!.tokens);
      if (xi > i) {
        const hit = [...tokensOf(x)].find((t) => toks.has(t));
        if (hit) { held.set(x.id, `after an incomplete event in ${hit} (${name(e)})`); return; }
      } else {
        const d = x.disps.find((dp) => toks.has(dp.token) && daysBefore(e.date, dp.date) >= 0 && daysBefore(e.date, dp.date) <= 30);
        if (d) {
          held.set(x.id, d.date === e.date ? `same UK day as an incomplete event in ${d.token} (${name(e)})`
            : `disposal in the 30 days before an incomplete event in ${d.token} (${name(e)})`);
          return;
        }
      }
    }
  });
  return held;
}

/** Why the totals are provisional, or null when nothing is incomplete. */
export function provisionalReason(events: Event[], held: Map<string, string> = heldEvents(events)): string | null {
  const inc = events.filter((e) => e.incomplete);
  if (!inc.length) return null;
  const others = held.size - inc.length;
  return `${inc.length} incomplete event(s) needing review (${inc.map((e) => `${e.date} ${name(e)} ${e.incomplete!.tokens.join("+")}`).join("; ")})`
    + `${others ? ` and ${others} other event(s) held with them` : ""}; figures will change when resolved`;
}
