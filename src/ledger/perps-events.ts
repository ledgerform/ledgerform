// Jupiter Perps events, read from the program's own output with Ledgerform's description of their byte layout.
// The program reports what it did as a call to itself (an inner instruction) whose data is: an 8-byte event marker,
// the event's 8-byte tag (the first 8 bytes of sha256("event:<EventName>")), then the event's values one after another
// in little-endian form. The table below gives, for each event Ledgerform reads, its values in the order they appear,
// with Ledgerform's own names and these types:
//   key  a 32-byte account address       u8  one byte (also used for a kind or a side)     bool  one byte, 0 or 1
//   u64  unsigned 8 bytes                i64  signed 8 bytes                                ?T    one byte 0 (none) or 1, then T
// Every event must use its whole payload, apart from two trailing additions the program makes that are pinned here
// (TRAILING); an unknown event, a different length or a non-zero pinned byte is an error. Pure.
// The layouts were checked against thousands of on-chain events of nine types; five types not yet seen on chain are
// read but never used for an amount, or are held (the liquidation event only marks the whole position as closed).
import crypto from "node:crypto";

export const PERPS_PROGRAM = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const MARKER = "e445a52e51cb9a1d";

/** Each event's values, in order ("name:type"). */
export const LAYOUTS: Record<string, string> = {
  CreatePositionRequestEvent: "owner:key pool:key position:key side:u8 marketMint:key marketCustody:key collMint:key collCustody:key request:key requestMint:key "
    + "sizeUsd:u64 collateral:u64 slippagePrice:?u64 minOut:?u64 preSwap:?u64 change:u8 time:i64 referrer:?key",
  InstantCreateTpslEvent: "owner:key pool:key position:key side:u8 marketMint:key marketCustody:key collCustody:key request:key requestMint:key "
    + "sizeUsd:u64 collateral:u64 whole:bool time:i64",
  InstantUpdateTpslEvent: "owner:key pool:key position:key side:u8 marketMint:key marketCustody:key collCustody:key request:key requestMint:key "
    + "sizeUsd:u64 collateral:u64 whole:bool time:i64",
  ClosePositionRequestEvent: "whole:?bool done:bool change:u8 requestKind:u8 side:u8 request:key owner:key mint:key amount:u64",
  IncreasePositionEvent: "position:key side:u8 marketCustody:key collCustody:key sizeUsdAfter:u64 marketMint:key request:key requestMint:key change:u8 "
    + "requestKind:u8 requestCollateral:u64 owner:key pool:key sizeUsd:u64 collUsd:u64 collTokens:u64 price:u64 slippagePrice:?u64 feeTokens:u64 feesUsd:u64 "
    + "time:i64 referrer:?key openCloseFeeUsd:u64 borrowFeeUsd:u64 impactFeeUsd:u64",
  IncreasePositionPreSwapEvent: "request:key moved:u64 custodyBefore:u64",
  DecreasePositionEvent: "position:key side:u8 marketCustody:key collCustody:key sizeUsdAfter:u64 marketMint:key request:key requestMint:key change:u8 "
    + "requestKind:u8 profit:bool pnlUsd:u64 owner:key pool:key sizeUsd:u64 paidOutUsd:u64 paidOutTokens:?u64 price:u64 slippagePrice:?u64 feesUsd:u64 "
    + "time:i64 referrer:?key openCloseFeeUsd:u64 borrowFeeUsd:u64 impactFeeUsd:u64 collUsdBefore:u64 collUsdAfter:u64 positionOpened:i64 entryPrice:u64",
  DecreasePositionPostSwapEvent: "request:key swapTokens:u64 minOut:?u64",
  LiquidateFullPositionEvent: "position:key side:u8 marketCustody:key collCustody:key collMint:key marketMint:key sizeUsd:u64 profit:bool pnlUsd:u64 "
    + "owner:key pool:key paidOutUsd:u64 paidOutTokens:u64 price:u64 feesUsd:u64 liqFeeUsd:u64 time:i64 openCloseFeeUsd:u64 borrowFeeUsd:u64 impactFeeUsd:u64 "
    + "collUsdBefore:u64 collUsdAfter:u64 positionOpened:i64 entryPrice:u64",
  PoolSwapEvent: "inCustody:key outCustody:key pool:key tokensIn:u64 tokensOut:u64 usdValue:u64 tokensOutNet:u64 feeRate:u64 owner:key destination:key",
  PoolSwapExactOutEvent: "inCustody:key outCustody:key pool:key tokensIn:u64 tokensInNet:u64 tokensOut:u64 usdValue:u64 feeRate:u64 owner:key destination:key",
  InstantCreateLimitOrderEvent: "owner:key pool:key position:key side:u8 marketMint:key marketCustody:key collMint:key collCustody:key request:key requestMint:key "
    + "sizeUsd:u64 collateral:u64 time:i64",
  InstantIncreasePositionEvent: "position:key side:u8 marketCustody:key collCustody:key sizeUsdAfter:u64 marketMint:key owner:key pool:key sizeUsd:u64 collUsd:u64 "
    + "collTokens:u64 price:u64 slippagePrice:u64 feeTokens:u64 feesUsd:u64 time:i64 referrer:?key openCloseFeeUsd:u64 borrowFeeUsd:u64 impactFeeUsd:u64",
  InstantDecreasePositionEvent: "position:key side:u8 marketCustody:key collCustody:key sizeUsdAfter:u64 marketMint:key payoutMint:key profit:bool pnlUsd:u64 "
    + "owner:key pool:key sizeUsd:u64 paidOutUsd:u64 paidOutTokens:u64 price:u64 slippagePrice:u64 feesUsd:u64 time:i64 referrer:?key openCloseFeeUsd:u64 "
    + "borrowFeeUsd:u64 collUsdBefore:u64 collUsdAfter:u64 impactFeeUsd:u64 positionOpened:i64 entryPrice:u64",
};

/** Bytes the program now appends to two events, accepted only exactly as here. */
export const TRAILING: Record<string, { bytes: number; zero?: boolean; as?: string }> = {
  ClosePositionRequestEvent: { bytes: 8, as: "requestCreated" },      // the time the request was created (i64)
  InstantDecreasePositionEvent: { bytes: 1, zero: true },              // one byte, always 00
};

export interface PerpsEvent { name: string; f: Record<string, unknown>; /** total length of the event data, bytes */ bytes?: number }
type Field = { name: string; type: string; optional: boolean };
const fields = (layout: string): Field[] => layout.split(/\s+/).filter(Boolean).map((p) => {
  const [name, t] = p.split(":") as [string, string];
  return { name, type: t.replace(/^\?/, ""), optional: t.startsWith("?") };
});
const FIELDS = Object.fromEntries(Object.entries(LAYOUTS).map(([n, l]) => [n, fields(l)]));
const tagOf = (name: string) => crypto.createHash("sha256").update(`event:${name}`).digest().subarray(0, 8).toString("hex");
const BY_TAG = new Map(Object.keys(LAYOUTS).map((n) => [tagOf(n), n]));
const SIZE: Record<string, number> = { key: 32, u8: 1, bool: 1, u64: 8, i64: 8 };

// ---- base58 (Solana keys and instruction data) ----
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function b58decode(s: string): Buffer {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error("bad base58"); n = n * 58n + BigInt(i); }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  for (const c of s) { if (c !== "1") break; out.unshift(0); }
  return Buffer.from(out);
}
export function b58encode(b: Buffer): string {
  let n = BigInt(`0x${b.toString("hex") || "0"}`), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x !== 0) break; s = `1${s}`; }
  return s;
}

function readValue(type: string, b: Buffer, o: number): [unknown, number] {
  if (o + SIZE[type]! > b.length) throw new Error("ends early: fewer bytes than its layout");
  switch (type) {
    case "key": return [b58encode(b.subarray(o, o + 32)), o + 32];
    case "u8": return [b.readUInt8(o), o + 1];
    case "bool": if (b[o]! > 1) throw new Error(`bool byte ${b[o]}`); return [b[o] === 1, o + 1];
    case "u64": return [b.readBigUInt64LE(o), o + 8];
    case "i64": return [b.readBigInt64LE(o), o + 8];
    default: throw new Error(`type ${type} not handled`);
  }
}

/** Read one event (the inner-instruction data). Throws on anything unknown or different from its layout. */
export function decodeEvent(data: Buffer): PerpsEvent {
  const tag = data.subarray(8, 16).toString("hex"), name = BY_TAG.get(tag);
  if (!name) throw new Error(`unknown Jupiter Perps event ${tag} (${data.length} bytes)`);
  const who = `${name} (${data.length} bytes)`, p = data.subarray(16), f: Record<string, unknown> = {};
  let o = 0;
  try {
    for (const fl of FIELDS[name]!) {
      if (fl.optional) {
        if (o >= p.length) throw new Error("ends early: fewer bytes than its layout");
        const t = p[o]; o++;
        if (t === 0) { f[fl.name] = null; continue; }
        if (t !== 1) throw new Error(`option tag ${t}`);
      }
      [f[fl.name], o] = readValue(fl.type, p, o);
    }
  } catch (e) { throw new Error(`${who}: does not match its layout (${(e as Error).message})`); }
  const extra = p.length - o, pin = TRAILING[name];
  if (pin) {
    if (extra !== pin.bytes) throw new Error(`${who}: ${extra} byte(s) after its values; pinned ${pin.bytes} (${pin.bytes - extra > 0 ? `${pin.bytes - extra} byte(s) fewer than pinned` : "more than pinned"})`);
    if (pin.zero && p.subarray(o).some((x) => x !== 0)) throw new Error(`${who}: pinned trailing byte(s) must be 00, found ${p.subarray(o).toString("hex")}`);
    if (pin.as) f[pin.as] = p.readBigInt64LE(o);
  } else if (extra !== 0) throw new Error(`${who}: ${extra > 0 ? `${extra} byte(s) more than its layout` : `${-extra} byte(s) fewer than its layout`}`);
  return { name, f, bytes: data.length };
}

/** Write an event from its layout (tests build made-up events with it). Missing values are zero, false or none; the
 *  pinned trailing bytes are not added. */
export function encodeEvent(name: string, f: Record<string, unknown>): Buffer {
  const fl = FIELDS[name];
  if (!fl) throw new Error(`no layout for ${name}`);
  const parts: Buffer[] = [Buffer.from(MARKER, "hex"), Buffer.from(tagOf(name), "hex")];
  for (const x of fl) {
    const v = f[x.name];
    if (x.optional) { if (v === null || v === undefined) { parts.push(Buffer.from([0])); continue; } parts.push(Buffer.from([1])); }
    const b = Buffer.alloc(SIZE[x.type]!);
    if (x.type === "key") { if (v !== undefined) { const k = b58decode(String(v)); k.copy(b, 32 - k.length); } }
    else if (x.type === "bool") b[0] = v ? 1 : 0;
    else if (x.type === "u8") b.writeUInt8(Number(v ?? 0));
    else if (x.type === "u64") b.writeBigUInt64LE(BigInt((v as bigint | number | undefined) ?? 0));
    else if (x.type === "i64") b.writeBigInt64LE(BigInt((v as bigint | number | undefined) ?? 0));
    parts.push(b);
  }
  return Buffer.concat(parts);
}

/** All Perps events of a stored raw transaction (jsonParsed), in order, and anything that could not be read.
 *  A failed transaction has no events (nothing happened on chain). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function perpsEventsOf(raw: any): { events: PerpsEvent[]; errors: string[] } {
  const events: PerpsEvent[] = [], errors: string[] = [];
  if (!raw?.meta || raw.meta.err) return { events, errors };
  for (const g of raw.meta.innerInstructions ?? []) for (const ix of g.instructions ?? []) {
    if (ix.programId !== PERPS_PROGRAM || typeof ix.data !== "string") continue;
    let data: Buffer;
    try { data = b58decode(ix.data); } catch { errors.push("Perps inner instruction data is not base58"); continue; }
    if (data.subarray(0, 8).toString("hex") !== MARKER) continue;          // an inner Perps call that is not an event
    try { events.push(decodeEvent(data)); } catch (e) { errors.push((e as Error).message); }
  }
  return { events, errors };
}
