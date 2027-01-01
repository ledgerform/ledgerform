// Jupiter Perps tracked per position from the program's events: collateral per position, partial closes by the
// collateral they release (checked against the exact payout), keeper fills from requests, money held by orders,
// rent on the wallet's own token accounts, and transactions whose effect cannot be booked (held). Everything here is
// made up: positions, requests and amounts are invented round values.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, type PriceAt, type TxRow } from "./pool/events.js";
import { heldEvents } from "./pool/held.js";
import { poolVsHoldings } from "./pool.js";
import { closeReq, createReq, dec, inc, KIT_WALLET, limitOrder, liq, ptx, USDC_CUSTODY, USDC_MINT_T } from "./perps-testkit.js";

const T = 1797600000, H = 3600;
const price: PriceAt = (t) => ({ gbp: t === "SOL" ? 100 : 0.8, source: "test" });
const lots: ManualRow[] = [{ id: "solLot", kind: "acquisition", ts: T - 30 * 86400, asset: "SOL", amount: "10", costGbp: 500, location: "Exchange" },
  { id: "usdcLot", kind: "acquisition", ts: T - 30 * 86400, asset: "USDC", amount: "500", costGbp: 400, location: "Exchange" }];
const fund = ptx("deposit_from_exchange", T - 29 * 86400, [["SOL", 10_000_000_000n, 1000], ["USDC", 500_000_000n, 400]], [], { perps: undefined });
const SOL = (n: number) => BigInt(Math.round(n * 1e9));
const disposedOf = (b: ReturnType<typeof buildEvents>, sig: string) => b.events.find((e) => e.signature === sig)!.disps.filter((d) => !d.id.endsWith(":fee"));
const sigOf = (t: TxRow) => t.signature;

test("two positions in one wallet: each close disposes of its own position's collateral", () => {
  const openA = ptx("perps_open", T, [["SOL", -SOL(1), -100]], [inc({ pos: "PosA", sizeAfter: 200_000_000, sizeDelta: 200_000_000 })]);
  const openB = ptx("perps_open", T + H, [["SOL", -SOL(2), -200]], [inc({ pos: "PosB", sizeAfter: 400_000_000, sizeDelta: 400_000_000 })]);
  const closeB = ptx("perps_close", T + 2 * H, [["SOL", SOL(2.1), 210]], [dec({ pos: "PosB", sizeAfter: 0, sizeDelta: 400_000_000, collBefore: 200_000_000, collAfter: 0 })]);
  const closeA = ptx("perps_close", T + 3 * H, [["SOL", SOL(0.9), 90]], [dec({ pos: "PosA", sizeAfter: 0, sizeDelta: 200_000_000, collBefore: 100_000_000, collAfter: 0 })]);
  const b = buildEvents([fund, openA, openB, closeB, closeA], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(disposedOf(b, sigOf(closeB)).map((d) => [d.token, d.qty]), [["SOL", 2_000_000_000]]);
  assert.deepEqual(disposedOf(b, sigOf(closeA)).map((d) => [d.token, d.qty]), [["SOL", 1_000_000_000]]);
});

test("a partial close disposes of the share of collateral it releases, and the rest at the final close", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(2), -200]], [inc({ pos: "PosP", sizeAfter: 400_000_000, sizeDelta: 400_000_000 })]);
  // a quarter of the collateral (50 of 200 USD) comes out first, then the rest
  const part = ptx("perps_close", T + H, [["SOL", SOL(0.6), 60]], [dec({ pos: "PosP", sizeAfter: 300_000_000, sizeDelta: 100_000_000, collBefore: 200_000_000, collAfter: 150_000_000, pnl: 10_000_000 })]);
  const rest = ptx("perps_close", T + 2 * H, [["SOL", SOL(1.4), 140]], [dec({ pos: "PosP", sizeAfter: 0, sizeDelta: 300_000_000, collBefore: 150_000_000, collAfter: 0 })]);
  const b = buildEvents([fund, open, part, rest], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(disposedOf(b, sigOf(part)).map((d) => [d.token, d.qty]), [["SOL", 500_000_000]]);
  assert.deepEqual(disposedOf(b, sigOf(rest)).map((d) => [d.token, d.qty]), [["SOL", 1_500_000_000]]);
});

test("a partial close whose payout does not add up (collateral released + result - fees) is held, not guessed", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(2), -200]], [inc({ pos: "PosQ", sizeAfter: 400_000_000, sizeDelta: 400_000_000 })]);
  const part = ptx("perps_close", T + H, [["SOL", SOL(0.6), 60]], [dec({ pos: "PosQ", sizeAfter: 300_000_000, sizeDelta: 100_000_000, collBefore: 200_000_000, collAfter: 150_000_000, payout: 70_000_000 })]);
  const b = buildEvents([fund, open, part], lots, price);
  const e = b.events.find((x) => x.signature === sigOf(part))!;
  assert.ok(e.incomplete, "a close whose payout does not match was booked");
  assert.ok(b.errors.some((x) => x.includes(sigOf(part).slice(0, 8))));
});

test("a keeper fill of an increase request opens the position from the collateral the request held", () => {
  const place = ptx("perps_open", T, [["SOL", -SOL(1.5), -150]], [createReq("PosK", "ReqK", 1, 1_500_000_000)], { walletPaidFee: false });
  const fill = ptx("perps_open", T + 60, [], [inc({ pos: "PosK", sizeAfter: 300_000_000, sizeDelta: 300_000_000, keeper: true, request: "ReqK", collTok: 1_500_000_000 }),
    closeReq("ReqK", 0, true, T)], { walletPaidFee: false });
  const close = ptx("perps_close", T + 2 * H, [["SOL", SOL(1.6), 160]], [dec({ pos: "PosK", sizeAfter: 0, sizeDelta: 300_000_000, collBefore: 150_000_000, collAfter: 0 })]);
  const b = buildEvents([fund, place, fill, close], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(disposedOf(b, sigOf(close)).map((d) => [d.token, d.qty]), [["SOL", 1_500_000_000]]);
});

test("a limit order's money: all of it back on a cancel is no event; less than it held comes back, the cancel is held", () => {
  const place = ptx("perps_limit_place", T, [["SOL", -SOL(1), -100]], [limitOrder("PosL", "ReqL", 1_000_000_000)], { walletPaidFee: false });
  const all = ptx("perps_request_cancel", T + H, [["SOL", SOL(1), 100]], [closeReq("ReqL", 1_000_000_000)], { walletPaidFee: false });
  const ok = buildEvents([fund, place, all], lots, price);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.events.filter((e) => e.signature === sigOf(all)).flatMap((e) => [...e.acqs, ...e.disps]), []);
  const place2 = ptx("perps_limit_place", T, [["SOL", -SOL(1), -100]], [limitOrder("PosM", "ReqM", 1_000_000_000)], { walletPaidFee: false });
  const short = ptx("perps_request_cancel", T + H, [["SOL", SOL(0.75), 75]], [closeReq("ReqM", 750_000_000)], { walletPaidFee: false });
  const bad = buildEvents([fund, place2, short], lots, price);
  assert.ok(bad.errors.length > 0, "an order that did not give all its money back passed quietly");
});

test("rent on the wallet's own wrapped-SOL account created in a perps transaction is its own money: not spent, and not income when the account closes later", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(1.002), -100.2]], [inc({ pos: "PosR", sizeAfter: 200_000_000, sizeDelta: 200_000_000 })]);
  open.perps!.accounts = { created: [], closed: [], ownCreated: [["SynOwnWsol", 2_000_000]], ownClosed: [] };
  const close = ptx("perps_close", T + H, [["SOL", SOL(1.1), 110]], [dec({ pos: "PosR", sizeAfter: 0, sizeDelta: 200_000_000, collBefore: 100_000_000, collAfter: 0 })]);
  // the account is closed by a later, ordinary transaction: its rent comes back to the wallet
  const shut: TxRow = { signature: "SynShutOwnWsol", wallet: KIT_WALLET, label: "PERPS", type: "fee_only", blockTime: T + 2 * H, feeLamports: 5000, walletPaidFee: false,
    legs: [{ symbol: "SOL", deltaRaw: 2_000_000n, gbp: 0.2 }], ownClosed: [["SynOwnWsol", 2_000_000]] };
  const b = buildEvents([fund, open, close, shut], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(disposedOf(b, sigOf(close)).map((d) => [d.token, d.qty]), [["SOL", 1_000_000_000]], "the rent was counted as collateral");
  assert.deepEqual(b.events.filter((e) => e.signature === "SynShutOwnWsol").flatMap((e) => e.acqs), [], "the rent coming back was counted as income");
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token}: pool ${c.pooled} vs held ${c.held}`);
});

test("a perps transaction whose events cannot be read is held with SOL, USDC and every coin the wallet has posted, and later events in them wait", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(1), -100]], [inc({ pos: "PosU", sizeAfter: 200_000_000, sizeDelta: 200_000_000 })]);
  const unreadable = ptx("perps_close", T + H, [["USDC", 120_000_000n, 96]], [], { perps: { events: [], errors: ["an event that does not match its layout"] } });
  const later = ptx("swap", T + 2 * H, [["SOL", -SOL(0.5), -50], ["USDC", 62_500_000n, 50]], [], { perps: undefined, label: "SPOT" });
  const b = buildEvents([fund, open, unreadable, later], lots, price);
  const e = b.events.find((x) => x.signature === sigOf(unreadable))!;
  assert.match(e.incomplete?.reason ?? "", /Jupiter Perps events could not be read/);
  assert.ok(["SOL", "USDC"].every((t) => e.incomplete!.tokens.includes(t)), e.incomplete!.tokens.join(","));
  assert.ok(heldEvents(b.events).has(b.events.find((x) => x.signature === sigOf(later))!.id), "a later SOL/USDC event was not held");
});

test("a perps close paid out in a coin the engine does not pool is held, even when no pooled coin moved", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(1), -100]], [inc({ pos: "PosX", sizeAfter: 200_000_000, sizeDelta: 200_000_000 })]);
  const close = ptx("perps_close", T + H, [["JUNK", 7_000_000n, null]], [dec({ pos: "PosX", sizeAfter: 0, sizeDelta: 200_000_000, collBefore: 100_000_000, collAfter: 0 })], { walletPaidFee: false });
  const b = buildEvents([fund, open, close], lots, price);
  const e = b.events.find((x) => x.signature === sigOf(close))!;
  assert.match(e.incomplete?.reason ?? "", /JUNK moved but is not pooled/);
  assert.ok(e.incomplete!.tokens.includes("SOL") && e.incomplete!.tokens.includes("USDC"));
});

test("a position owned by another wallet is not this wallet's: held, never booked", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(1), -100]], [inc({ pos: "PosO", sizeAfter: 200_000_000, sizeDelta: 200_000_000, owner: "SynSomeoneElse" })]);
  const b = buildEvents([fund, open], lots, price);
  assert.match(b.events.find((x) => x.signature === sigOf(open))!.incomplete?.reason ?? "", /is not this wallet/);
});

test("a liquidation: nothing comes back; the collateral is disposed of for nothing (a loss of its cost)", () => {
  const open = ptx("perps_open", T, [["SOL", -SOL(1), -100]], [inc({ pos: "PosZ", sizeAfter: 200_000_000, sizeDelta: 200_000_000 })]);
  const gone = ptx("perps_close", T + H, [], [liq({ pos: "PosZ", sizeBefore: 200_000_000, collBefore: 100_000_000, pnl: 100_000_000 })], { walletPaidFee: false });
  const b = buildEvents([fund, open, gone], lots, price);
  assert.deepEqual(b.errors, []);
  const d = disposedOf(b, sigOf(gone));
  assert.deepEqual(d.map((x) => [x.token, x.qty, x.proceeds]), [["SOL", 1_000_000_000, 0]]);
});

test("a USDC limit order filled by the keeper: the 100 USDC the order held becomes the short's collateral, and the close disposes of that USDC", () => {
  const USD = (n: number) => BigInt(Math.round(n * 1e6));
  const place = ptx("perps_limit_place", T, [["USDC", -USD(100), -80]], [limitOrder("PosU", "ReqU", 100_000_000, USDC_MINT_T, { side: 2, collCustody: USDC_CUSTODY })],
    { walletPaidFee: false });
  const fill = ptx("perps_open", T + 60, [], [inc({ pos: "PosU", side: 2, collCustody: USDC_CUSTODY, requestMint: USDC_MINT_T, sizeAfter: 300_000_000, sizeDelta: 300_000_000,
    keeper: true, request: "ReqU", collTok: 100_000_000, collUsd: 100_000_000 }), closeReq("ReqU", 0, true, T)], { walletPaidFee: false });
  const close = ptx("perps_close", T + 2 * H, [["USDC", USD(110), 88]], [dec({ pos: "PosU", side: 2, collCustody: USDC_CUSTODY, payoutMint: USDC_MINT_T, sizeAfter: 0,
    sizeDelta: 300_000_000, collBefore: 100_000_000, collAfter: 0, pnl: 10_060_000, fee: 60_000 })]);
  const b = buildEvents([fund, place, fill, close], lots, price);
  assert.deepEqual(b.errors, []);
  assert.deepEqual(b.events.filter((e) => e.signature === sigOf(place) || e.signature === sigOf(fill)).flatMap((e) => [...e.acqs, ...e.disps].filter((x) => !x.id.endsWith(":fee"))), [],
    "placing or filling the order booked a disposal");
  assert.deepEqual(disposedOf(b, sigOf(close)).map((d) => [d.token, d.qty]), [["USDC", 100_000_000]]);
});
