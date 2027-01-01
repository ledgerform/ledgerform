// Jupiter Perps events, read with Ledgerform's own description of their byte layout (src/ledger/perps-events.ts).
// Every event here is made up: keys, amounts and times are invented.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { b58encode, decodeEvent, encodeEvent, LAYOUTS, PERPS_PROGRAM, perpsEventsOf } from "./ledger/perps-events.js";

const key = (tag: string) => b58encode(crypto.createHash("sha256").update(tag).digest());   // a made-up 32-byte key
const tagOf = (name: string) => crypto.createHash("sha256").update(`event:${name}`).digest().subarray(0, 8).toString("hex");

test("each event's 8-byte tag is the first 8 bytes of sha256(\"event:<name>\"), after the event marker", () => {
  for (const name of Object.keys(LAYOUTS)) {
    const b = encodeEvent(name, {});
    assert.equal(b.subarray(0, 8).toString("hex"), "e445a52e51cb9a1d", name);
    assert.equal(b.subarray(8, 16).toString("hex"), tagOf(name), name);
  }
  assert.equal(Object.keys(LAYOUTS).length, 14);
});

test("a made-up increase, decrease and close request read back exactly as written, field by field", () => {
  const inc = { position: key("pos-a"), side: 1, marketCustody: key("sol-custody"), collCustody: key("usdc-custody"), sizeUsdAfter: 250_000_000n, marketMint: key("sol-mint"),
    owner: key("owner-a"), pool: key("pool"), sizeUsd: 250_000_000n, collUsd: 50_000_000n, collTokens: 50_000_000n, price: 120_000_000n, slippagePrice: 121_000_000n,
    feeTokens: 125_000n, feesUsd: 125_000n, time: 1_700_000_100n, referrer: null, openCloseFeeUsd: 100_000n, borrowFeeUsd: 0n, impactFeeUsd: 25_000n };
  const d = decodeEvent(encodeEvent("InstantIncreasePositionEvent", inc));
  assert.equal(d.name, "InstantIncreasePositionEvent");
  assert.deepEqual(d.f, inc);
  const dec = { position: key("pos-a"), side: 1, marketCustody: key("sol-custody"), collCustody: key("usdc-custody"), sizeUsdAfter: 0n, marketMint: key("sol-mint"),
    payoutMint: key("usdc-mint"), profit: true, pnlUsd: 10_000_000n, owner: key("owner-a"), pool: key("pool"), sizeUsd: 250_000_000n, paidOutUsd: 59_700_000n,
    paidOutTokens: 59_700_000n, price: 126_000_000n, slippagePrice: 125_000_000n, feesUsd: 300_000n, time: 1_700_000_900n, referrer: key("ref"),
    openCloseFeeUsd: 250_000n, borrowFeeUsd: 50_000n, collUsdBefore: 50_000_000n, collUsdAfter: 0n, impactFeeUsd: 0n, positionOpened: 1_700_000_100n, entryPrice: 120_000_000n };
  // the one trailing byte the program adds to this event (always 00) is accepted
  const decBytes = Buffer.concat([encodeEvent("InstantDecreasePositionEvent", dec), Buffer.from([0])]);
  assert.deepEqual(decodeEvent(decBytes).f, dec);
  // the close request carries the request's creation time in 8 trailing bytes
  const req = { whole: true, done: false, change: 2, requestKind: 0, side: 1, request: key("req-a"), owner: key("owner-a"), mint: key("usdc-mint"), amount: 0n };
  const t = Buffer.alloc(8); t.writeBigInt64LE(1_700_000_500n);
  assert.deepEqual(decodeEvent(Buffer.concat([encodeEvent("ClosePositionRequestEvent", req), t])).f, { ...req, requestCreated: 1_700_000_500n });
});

test("anything not exactly as described is an error: an unknown event, a short or long payload, a non-zero pinned byte, a bad bool or option tag", () => {
  const unknown = Buffer.concat([Buffer.from("e445a52e51cb9a1d", "hex"), Buffer.from(tagOf("SomethingElseEvent"), "hex"), Buffer.alloc(40)]);
  assert.throws(() => decodeEvent(unknown), /unknown Jupiter Perps event/);
  const swap = encodeEvent("PoolSwapEvent", { tokensIn: 1n });
  assert.throws(() => decodeEvent(swap.subarray(0, swap.length - 1)), /fewer/);
  assert.throws(() => decodeEvent(Buffer.concat([swap, Buffer.from([0])])), /more/);
  const dec = encodeEvent("InstantDecreasePositionEvent", {});
  assert.throws(() => decodeEvent(Buffer.concat([dec, Buffer.from([7])])), /must be 00/);
  assert.throws(() => decodeEvent(dec), /fewer than pinned/);
  const req = encodeEvent("ClosePositionRequestEvent", {});
  assert.throws(() => decodeEvent(req), /fewer than pinned/);
  const badBool = Buffer.from(encodeEvent("ClosePositionRequestEvent", { whole: null })); badBool[16 + 1] = 2;   // "done" is a bool
  assert.throws(() => decodeEvent(Buffer.concat([badBool, Buffer.alloc(8)])), /bool/);
  const badOpt = Buffer.from(req); badOpt[16] = 5;                                                               // option tag
  assert.throws(() => decodeEvent(Buffer.concat([badOpt, Buffer.alloc(8)])), /option/);
});

test("perpsEventsOf reads the Perps program's event self-calls from a transaction, skips other inner calls, and lists what it cannot read", () => {
  const ev = encodeEvent("PoolSwapEvent", { tokensIn: 5n, tokensOut: 4n });
  const raw = { meta: { err: null, innerInstructions: [{ index: 0, instructions: [
    { programId: PERPS_PROGRAM, data: b58encode(ev) },
    { programId: PERPS_PROGRAM, data: b58encode(Buffer.from("0102030405060708", "hex")) },          // a Perps call that is not an event
    { programId: key("other-program"), data: b58encode(ev) },                                          // another program
    { programId: PERPS_PROGRAM, data: b58encode(ev.subarray(0, 30)) }] }] } };
  const r = perpsEventsOf(raw);
  assert.deepEqual(r.events.map((e) => [e.name, e.f.tokensIn, e.f.tokensOut]), [["PoolSwapEvent", 5n, 4n]]);
  assert.equal(r.errors.length, 1);
  assert.deepEqual(perpsEventsOf({ meta: { err: { x: 1 }, innerInstructions: [{ index: 0, instructions: [{ programId: PERPS_PROGRAM, data: b58encode(ev) }] }] } }),
    { events: [], errors: [] }, "a failed transaction has no events");
});

test("the liquidation event's size is the size before liquidation, so it is called sizeUsd (not sizeUsdAfter)", () => {
  assert.match(LAYOUTS.LiquidateFullPositionEvent!, /\bsizeUsd:u64\b/);
  assert.doesNotMatch(LAYOUTS.LiquidateFullPositionEvent!, /sizeUsdAfter/);
  const d = decodeEvent(encodeEvent("LiquidateFullPositionEvent", { sizeUsd: 300_000_000n }));
  assert.equal(d.f.sizeUsd, 300_000_000n);
});
