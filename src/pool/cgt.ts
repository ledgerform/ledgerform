// UK CGT share-matching for cryptoassets held by an individual (HMRC CRYPTO22200 onwards; TCGA 1992 s104/s105/s106A).
// Pure: no I/O. Per token: 1) same-day rule, 2) 30-day ("bed and breakfast") rule, earliest acquisition first,
// 3) Section 104 pool at average cost. Quantities are integer base units; GBP stays unrounded until output.
// Same-day acquisitions are treated as one acquisition and same-day disposals as one disposal (s105); the day's result is
// shared back to each disposal by quantity for cost and by its own proceeds for proceeds.

/** Pooled cryptoassets. POL comes only from manual entries (another chain); it never moves on Solana. BTC, ETH and USDT
 *  are the coins Jupiter Perps uses (their exact mints are in pool/coins.ts). */
export type Token = "SOL" | "USDC" | "POL" | "BTC" | "ETH" | "USDT";
export const TOKENS: Token[] = ["SOL", "USDC", "POL", "BTC", "ETH", "USDT"];
export interface Acq { id: string; eventId: string; token: Token; ts: number; date: string; qty: number; cost: number }
export interface Disp { id: string; eventId: string; token: Token; ts: number; date: string; qty: number; proceeds: number }
export type Rule = "same-day" | "30-day" | "s104";
export interface MatchRow { dispId: string; eventId: string; token: Token; date: string; qty: number; proceeds: number; cost: number; gain: number; rule: Rule; acqDate?: string }
export interface PoolState { token: Token; qty: number; cost: number }
export interface Result { rows: MatchRow[]; pools: PoolState[]; warnings: string[] }

interface DayBucket { date: string; aq: number; ac: number; dq: number; dp: number; disps: Disp[]; acqs: Acq[] }

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function matchToken(token: Token, acqs: Acq[], disps: Disp[]): Result {
  const warnings: string[] = [];
  const days = new Map<string, DayBucket>();
  const day = (date: string) => days.get(date) ?? days.set(date, { date, aq: 0, ac: 0, dq: 0, dp: 0, disps: [], acqs: [] }).get(date)!;
  for (const a of acqs) { const b = day(a.date); b.aq += a.qty; b.ac += a.cost; b.acqs.push(a); }
  for (const d of disps) { const b = day(d.date); b.dq += d.qty; b.dp += d.proceeds; b.disps.push(d); }
  const order = [...days.keys()].sort();

  // Day-level matches, later allocated to the individual disposals of that day by quantity.
  const dayMatches = new Map<string, { qty: number; proceeds: number; cost: number; rule: Rule; acqDate?: string }[]>();
  const push = (date: string, m: { qty: number; proceeds: number; cost: number; rule: Rule; acqDate?: string }) =>
    (dayMatches.get(date) ?? dayMatches.set(date, []).get(date)!).push(m);
  // Remaining (unmatched) quantities, and the proceeds/cost that go with them.
  const rem = new Map(order.map((d) => { const b = days.get(d)!; return [d, { aq: b.aq, ac: b.ac, dq: b.dq, dp: b.dp }]; }));

  // 1. Same day
  for (const d of order) {
    const r = rem.get(d)!;
    const m = Math.min(r.aq, r.dq);
    if (m <= 0) continue;
    const cost = r.ac * (m / r.aq), proceeds = r.dp * (m / r.dq);
    push(d, { qty: m, proceeds, cost, rule: "same-day", acqDate: d });
    r.aq -= m; r.ac -= cost; r.dq -= m; r.dp -= proceeds;
  }
  // 2. Thirty days: acquisitions in the 30 days AFTER the disposal, earliest first.
  for (const d of order) {
    const r = rem.get(d)!;
    if (r.dq <= 0) continue;
    const last = addDays(d, 30);
    for (const e of order) {
      if (e <= d || e > last || r.dq <= 0) continue;
      const a = rem.get(e)!;
      const m = Math.min(a.aq, r.dq);
      if (m <= 0) continue;
      const cost = a.ac * (m / a.aq), proceeds = r.dp * (m / r.dq);
      push(d, { qty: m, proceeds, cost, rule: "30-day", acqDate: e });
      a.aq -= m; a.ac -= cost; r.dq -= m; r.dp -= proceeds;
    }
  }
  // 3. Section 104 pool, chronological.
  let pq = 0, pc = 0;
  for (const d of order) {
    const r = rem.get(d)!;
    if (r.aq > 0) { pq += r.aq; pc += r.ac; }
    if (r.dq > 0) {
      let m = r.dq;
      if (m > pq) { warnings.push(`${token} ${d}: disposal of ${m} exceeds the pool (${pq}); matched ${pq}, ${m - pq} unmatched at nil cost`); }
      const take = Math.min(m, pq);
      const cost = pq > 0 ? pc * (take / pq) : 0;
      push(d, { qty: m, proceeds: r.dp, cost, rule: "s104" });
      pq -= take; pc -= cost; m = 0;
    }
  }

  // Allocate day matches back to individual disposals (see below).
  const rows: MatchRow[] = [];
  for (const d of order) {
    const b = days.get(d)!;
    for (const m of dayMatches.get(d) ?? []) {
      for (const x of b.disps) {
        // cost by quantity share; proceeds by the disposal's OWN share of the day's proceeds, so every disposal keeps
        // exactly what it received and agrees with its own journal (the day's totals are unchanged). A day whose
        // proceeds add up to nothing or less falls back to quantity share.
        const share = x.qty / b.dq, pShare = b.dp > 0 ? x.proceeds / b.dp : share;
        const proceeds = m.proceeds * pShare, cost = m.cost * share;
        rows.push({ dispId: x.id, eventId: x.eventId, token, date: d, qty: m.qty * share, proceeds, cost, gain: proceeds - cost, rule: m.rule, acqDate: m.acqDate });
      }
    }
  }
  return { rows, pools: [{ token, qty: pq, cost: pc }], warnings };
}

export function matchAll(acqs: Acq[], disps: Disp[]): Result {
  const out: Result = { rows: [], pools: [], warnings: [] };
  for (const t of TOKENS) {
    const r = matchToken(t, acqs.filter((a) => a.token === t), disps.filter((d) => d.token === t));
    out.rows.push(...r.rows); out.pools.push(...r.pools); out.warnings.push(...r.warnings);
  }
  return out;
}
