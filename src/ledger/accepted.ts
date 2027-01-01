// Accepted list: unknown transactions the owner has looked at and accepted (e.g. spam), by FULL signature, in
// config/accepted.json: { "accepted": [ { "signature": "<full signature>", "why": "<reason>" } ] }
// (copy config/accepted.example.json). An accepted transaction is still listed, as accepted, but not as a warning.
// Only a transaction that moved nothing (no coin of any kind, no fee paid by the wallet, not an escrow transaction)
// can be accepted; an entry for one that moved something is ignored and flagged.
// No file means an empty list. An unreadable or badly formed list never stops a run: it is treated as empty (nothing
// is accepted, every unknown stays open) and a clear warning is shown.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./config.js";

export interface AcceptedEntry { signature: string; why: string }
export interface AcceptedList { accepted: Map<string, string>; warning: string | null }
export const ACCEPTED_FILE = path.join(ROOT, "config", "accepted.json");
const FULL_SIG = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const unused = (file: string, why: string): AcceptedList =>
  ({ accepted: new Map(), warning: `accepted list not used (${path.basename(file)}: ${why}); treated as empty, so every unknown stays open` });

/** Parse the list's text. Never throws: any fault gives an empty list and a warning. The warning never quotes the
 *  file's contents. Pure. */
export function parseAccepted(text: string, file: string): AcceptedList {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return unused(file, "not valid JSON"); }
  if (!j || typeof j !== "object" || Array.isArray(j)) return unused(file, "expected an object with an \"accepted\" list");
  const list = (j as { accepted?: unknown }).accepted;
  if (!Array.isArray(list)) return unused(file, "\"accepted\" is not a list");
  const out = new Map<string, string>();
  for (const [i, e] of list.entries()) {
    if (!e || typeof e !== "object" || Array.isArray(e)) return unused(file, `entry ${i + 1} is not an object`);
    const { signature, why } = e as { signature?: unknown; why?: unknown };
    if (typeof signature !== "string" || !FULL_SIG.test(signature)) return unused(file, `entry ${i + 1} is not a full signature`);
    out.set(signature, typeof why === "string" && why ? why : "accepted");
  }
  return { accepted: out, warning: null };
}

/** Read the list. Never throws: no file is an empty list; an unreadable one is an empty list with a warning. */
export function readAccepted(file = ACCEPTED_FILE): AcceptedList {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { accepted: new Map(), warning: null } : unused(file, "file could not be read");
  }
  return parseAccepted(text, file);
}

/** The ledger summary line for a list that was not used. */
export const acceptedNote = (warning: string) => `- **Accepted list problem: ${warning}.**`;

/** An unknown the ledger may accept: it moved nothing, the wallet paid no fee, and it is not an escrow transaction
 *  (the pool never accepts an escrow transaction either). */
export const acceptable = (u: { legs: number; paid: number | boolean; escrow?: number | boolean }) => u.legs === 0 && !u.paid && !u.escrow;

/** Split unknown transactions into those still open, those accepted (on the list and moved nothing), and list entries
 *  ignored because the transaction moved something (those stay open too). Pure. */
export function splitUnknowns<T extends { signature: string }>(unknowns: T[], accepted: Map<string, string>, movedNothing: (u: T) => boolean): { open: T[]; accepted: T[]; ignored: T[] } {
  const out = { open: [] as T[], accepted: [] as T[], ignored: [] as T[] };
  for (const u of unknowns) {
    if (!accepted.has(u.signature)) out.open.push(u);
    else if (movedNothing(u)) out.accepted.push(u);
    else { out.ignored.push(u); out.open.push(u); }
  }
  return out;
}
