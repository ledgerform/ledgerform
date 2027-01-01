// BTC, ETH and USDT (the coins Jupiter Perps uses) are pooled like SOL and USDC; small unrequested SOL receipts; a manual
// sale for pounds sends the pounds to personal funds; stored unknowns are classified again on every run.
// Everything here is made up: wallets, signatures, amounts and prices are invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { Ledger } from "./ledger/db.js";
import { extract } from "./ledger/extract.js";
import { recheckUnknowns } from "./ledger/reclassify.js";
import { TOKENS } from "./pool/cgt.js";
import { COIN_OF_MINT, MINT_DECIMALS } from "./pool/coins.js";
import { buildEvents, type ManualRow, type PriceAt, type TxRow } from "./pool/events.js";
import { buildEventJournals } from "./xero/event-journals.js";
import { matchAll } from "./pool/cgt.js";
import { fakeAddress, fakeSignature, SPOT, STRANGER } from "./testkit.js";

const T = 1797600000;
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", BTC = "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", ETH = "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs";
const price: PriceAt = (t) => ({ gbp: ({ SOL: 100, USDC: 0.8, USDT: 0.8, BTC: 60000, ETH: 2400 } as Record<string, number>)[t] ?? 0, source: "test" });
const lots: ManualRow[] = [{ id: "usdcLot", kind: "acquisition", ts: T - 86400 * 30, asset: "USDC", amount: "500", costGbp: 400, location: "Exchange" }];
const swap = (sig: string, legs: [string, bigint, number | null][]): TxRow => ({ signature: sig, wallet: SPOT, label: "SPOT", type: "swap", blockTime: T, feeLamports: 5000,
  walletPaidFee: false, legs: legs.map(([symbol, deltaRaw, gbp]) => ({ symbol, deltaRaw, gbp })) });
const deposit = (sig: string, legs: [string, bigint, number | null][]): TxRow => ({ ...swap(sig, legs), type: "deposit_from_exchange", blockTime: T - 86400 * 29 });

test("the coins pooled include BTC, ETH and USDT, by their exact mints and decimals (BTC 8, ETH 8, USDT 6)", () => {
  assert.deepEqual(["BTC", "ETH", "USDT"].map((t) => TOKENS.includes(t as never)), [true, true, true]);
  assert.deepEqual([COIN_OF_MINT[BTC], COIN_OF_MINT[ETH], COIN_OF_MINT[USDT]], ["BTC", "ETH", "USDT"]);
  assert.deepEqual([MINT_DECIMALS[BTC], MINT_DECIMALS[ETH], MINT_DECIMALS[USDT]], [8, 8, 6]);
  assert.equal(COIN_OF_MINT[fakeAddress("SomeOtherBtcMint")], undefined, "another version of a coin is not pooled");
});

test("a USDC to USDT swap books both sides: a USDC disposal and USDT acquired at its value", () => {
  const s = swap("SynUsdcToUsdt", [["USDC", -100_000_000n, -80], ["USDT", 100_000_000n, 80]]);
  const b = buildEvents([deposit("SynDep", [["USDC", 500_000_000n, 400]]), s], lots, price);
  const e = b.events.find((x) => x.signature === "SynUsdcToUsdt")!;
  assert.equal(e.incomplete, undefined, e.incomplete?.reason);
  assert.deepEqual(e.disps.filter((d) => !d.id.endsWith(":fee")).map((d) => [d.token, d.qty]), [["USDC", 100_000_000]]);
  assert.deepEqual(e.acqs.map((a) => [a.token, a.qty]), [["USDT", 100_000_000]]);
});

test("a new coin valued more than 1% away from the trade's own rate is held, not guessed", () => {
  // 100 USDC (£80 at market) for 88 USDT: the trade's own rate says about £0.91 a USDT, the market £0.80: more than 1% apart
  const s = swap("SynBadRate", [["USDC", -100_000_000n, -80], ["USDT", 88_000_000n, 70.4]]);
  const b = buildEvents([deposit("SynDep", [["USDC", 500_000_000n, 400]]), s], lots, price);
  const e = b.events.find((x) => x.signature === "SynBadRate")!;
  assert.ok(e.incomplete, "a rate 12% away from the market price was booked");
});

const ctx: Context = { own: { [SPOT]: "SPOT" }, exchanges: {}, recurringSigners: [], dustMaxLamports: 10_000, dcaOrders: new Map() };
/** a stranger sends the wallet `lamports` of SOL; the stranger signs and pays the fee */
const receipt = (lamports: number, tag: string) => ({
  slot: 1, blockTime: T, version: 0,
  transaction: { signatures: [fakeSignature(tag)], message: { accountKeys: [{ pubkey: STRANGER, signer: true }, { pubkey: SPOT, signer: false }],
    instructions: [{ programId: "11111111111111111111111111111111", parsed: { type: "transfer", info: { source: STRANGER, destination: SPOT, lamports } } }] } },
  meta: { err: null, fee: 5000, preBalances: [1_000_000_000, 7_000_000], postBalances: [1_000_000_000 - 5000 - lamports, 7_000_000 + lamports], preTokenBalances: [], postTokenBalances: [],
    innerInstructions: [], logMessages: [] } });

test("a small unrequested SOL receipt (above the dust limit, under 0.001 SOL) is a small receipt; dust and 0.001 SOL or more are not", () => {
  assert.equal(classify(extract(receipt(500_000, "Small"), SPOT), ctx).type, "small_receipt");
  assert.equal(classify(extract(receipt(5_000, "Dust"), SPOT), ctx).type, "dust_spam");
  assert.equal(classify(extract(receipt(1_000_000, "Big"), SPOT), ctx).type, "unknown");
  // pooled as SOL received at market value, with no warning
  const row: TxRow = { signature: fakeSignature("Small"), wallet: SPOT, label: "SPOT", type: "small_receipt", blockTime: T, feeLamports: 5000, walletPaidFee: false,
    legs: [{ symbol: "SOL", deltaRaw: 500_000n, gbp: 0.05 }] };
  const b = buildEvents([row], [], price);
  assert.deepEqual(b.events.flatMap((e) => e.acqs.map((a) => [a.token, a.qty])), [["SOL", 500_000]]);
  assert.deepEqual(b.warnings, []);
});

test("a manual sale for pounds (kind sale_gbp): the pounds go to personal funds; the journal never shows the whole cost as a loss", () => {
  const manual: ManualRow[] = [{ id: "buy", kind: "acquisition", ts: T - 86400 * 40, asset: "SOL", amount: "2", costGbp: 150, location: "Exchange" },
    { id: "sell", kind: "sale_gbp", ts: T, asset: "SOL", amount: "-1", costGbp: null, considerationGbp: 90, location: "Exchange" }];
  const b = buildEvents([], manual, price);
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const j = buildEventJournals(b.events, r.rows).find((x) => x.kind === "manual_sale_gbp")!;
  const by = (acct: string) => j.lines.filter((l) => l.acct === acct).reduce((s, l) => s + l.pence, 0);
  assert.equal(by("FUNDING"), 9000, "the £90 received should be Dr personal funds");
  assert.equal(by("SOL_HOLD"), -7500, "the SOL at its pooled cost (£75)");
  assert.equal(by("GAINLOSS"), -1500, "a £15 gain");
});

test("stored unknowns are classified again on every run: one a newer rule recognises is saved with its new type", () => {
  const db = new Ledger(":memory:");
  db.upsertWallet(SPOT, "SPOT", "personal");
  const raw = receipt(500_000, "Recheck");
  db.saveRaw(fakeSignature("Recheck"), raw);
  const x = extract(raw, SPOT);
  db.saveTx(x, { type: "unknown", counterparty: null, counterpartyLabel: null, rule: "no rule matched", programs: [], notes: "review" });
  assert.equal(recheckUnknowns(db, ctx), 1);
  assert.equal((db.db.prepare("SELECT type FROM classifications WHERE signature = ?").get(fakeSignature("Recheck")) as { type: string }).type, "small_receipt");
});
