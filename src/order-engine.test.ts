// Jupiter order-engine swaps (the wallet signs, a relayer pays the fee, a maker fills), "no effect" only for known
// Bubblegum spam, the wrapped-SOL remainder, and each trade priced from its own minute. Everything here is made up:
// wallets, accounts, signatures, amounts and prices are invented; the program ids are public.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { BUBBLEGUM, PROGRAMS, USDC_MINT, WSOL_MINT } from "./ledger/config.js";
import { Ledger } from "./ledger/db.js";
import { extract } from "./ledger/extract.js";
import { recheckUnknowns } from "./ledger/reclassify.js";
import { buildEvents, type PriceAt, type TxRow } from "./pool/events.js";
import { priceLookup } from "./pool/read.js";
import { fakeAddress, fakeSignature, fakeTx, SPOT, type TokenBal, tokenTransfer } from "./testkit.js";

const OTHER_OWN = fakeAddress("FakeSecondOwnWa11et");
const RELAYER = fakeAddress("FakeRelayer"), MAKER = fakeAddress("FakeMaker");
const SPOT_USDC = fakeAddress("FakeSpotUsdcAcct"), MAKER_USDC = fakeAddress("FakeMakerUsdcAcct"), OTHER_USDC = fakeAddress("FakeOtherUsdcAcct");
const SPOT_WSOL = fakeAddress("FakeSpotWsolAcct"), MAKER_WSOL = fakeAddress("FakeMakerWsolAcct");
const ctx: Context = { own: { [SPOT]: "SPOT", [OTHER_OWN]: "SPOT2" }, exchanges: {}, recurringSigners: [], dustMaxLamports: 10_000, dcaOrders: new Map() };
const FILL = ["Program log: Instruction: Fill"];
const ENGINE = { programId: PROGRAMS.jupiterOrderEngine, data: "" };
const RENT = 2_039_280n;

/** 100 USDC out of the wallet's USDC account, 1 SOL into the wallet; the relayer pays the fee. */
function fill(o: { sig: string; signed?: boolean; logs?: string[]; extraTokens?: TokenBal[]; solIn?: bigint; others?: string[] } ) {
  const solIn = o.solIn ?? 1_000_000_000n;
  return fakeTx({ sig: fakeSignature(o.sig), feePayer: RELAYER, signers: o.signed === false ? [] : [SPOT],
    others: [SPOT, MAKER, SPOT_USDC, MAKER_USDC, ...(o.others ?? [])],
    solPre: { [SPOT]: 5_000_000_000n, [MAKER]: 9_000_000_000n }, solPost: { [SPOT]: 5_000_000_000n + solIn, [MAKER]: 9_000_000_000n - solIn },
    tokens: [{ index: 3, owner: SPOT, mint: USDC_MINT, pre: 300_000_000n, post: 200_000_000n }, { index: 4, owner: MAKER, mint: USDC_MINT, pre: 0n, post: 100_000_000n },
      ...(o.extraTokens ?? [])],
    instructions: [ENGINE, tokenTransfer(SPOT_USDC, MAKER_USDC, USDC_MINT, 100_000_000n, SPOT)], logs: o.logs ?? FILL });
}
const type = (tx: ReturnType<typeof fakeTx>) => classify(extract(tx, SPOT), ctx);

test("order engine: signed by the wallet, a Fill, one coin out and one different coin in: a swap", () => {
  assert.equal(type(fill({ sig: "OeClean" })).type, "swap");
});

test("order engine: not signed by the wallet, or no Fill in the log: unknown (held)", () => {
  assert.equal(type(fill({ sig: "OeUnsigned", signed: false })).type, "unknown");
  assert.equal(type(fill({ sig: "OeNoFill", logs: ["Program log: Instruction: Cancel"] })).type, "unknown");
});

test("order engine: the coin given going back up on ANY account of ours (here another own wallet's USDC account): unknown", () => {
  const c = type(fill({ sig: "OeCameBack", others: [OTHER_USDC], extraTokens: [{ index: 5, owner: OTHER_OWN, mint: USDC_MINT, pre: 0n, post: 5_000_000n }] }));
  assert.equal(c.type, "unknown");
  assert.match(c.rule, /went back up on an account of ours/);
});

test("order engine: two coins in (not exactly one coin out and one different coin in): unknown", () => {
  const OTHER_MINT = fakeAddress("FakeOtherMint"), SPOT_OTHER = fakeAddress("FakeSpotOtherAcct");
  const c = type(fill({ sig: "OeTwoIn", others: [SPOT_OTHER], extraTokens: [{ index: 5, owner: SPOT, mint: OTHER_MINT, pre: 0n, post: 7n }] }));
  assert.equal(c.type, "unknown");
  assert.match(c.rule, /not exactly one coin out/);
});

test("order engine, paying in SOL from the wallet's own wrapped SOL account: the unsold remainder coming back as the account closes is not 'came back'", () => {
  // the wallet's wrapped SOL account held 2 SOL (plus its rent); 1.5 SOL went to the maker; the account closed, giving the
  // wallet its rent and the 0.5 SOL not sold. 150 USDC came in.
  const tx = fakeTx({ sig: fakeSignature("OeWsol"), feePayer: RELAYER, signers: [SPOT], others: [SPOT, MAKER, SPOT_WSOL, MAKER_WSOL, SPOT_USDC, MAKER_USDC],
    solPre: { [SPOT]: 1_000_000_000n, [SPOT_WSOL]: 2_000_000_000n + RENT, [MAKER]: 9_000_000_000n, [MAKER_WSOL]: RENT },
    solPost: { [SPOT]: 1_500_000_000n + RENT, [SPOT_WSOL]: 0n, [MAKER]: 9_000_000_000n, [MAKER_WSOL]: 1_500_000_000n + RENT },
    tokens: [{ index: 3, owner: SPOT, mint: WSOL_MINT, pre: 2_000_000_000n, post: 0n }, { index: 4, owner: MAKER, mint: WSOL_MINT, pre: 0n, post: 1_500_000_000n },
      { index: 5, owner: SPOT, mint: USDC_MINT, pre: 0n, post: 150_000_000n }, { index: 6, owner: MAKER, mint: USDC_MINT, pre: 500_000_000n, post: 350_000_000n }],
    instructions: [ENGINE, tokenTransfer(SPOT_WSOL, MAKER_WSOL, WSOL_MINT, 1_500_000_000n, SPOT), tokenTransfer(MAKER_USDC, SPOT_USDC, USDC_MINT, 150_000_000n, MAKER)], logs: FILL });
  const c = type(tx);
  assert.equal(c.type, "swap", c.rule);
});

test("order-engine swap: rent the wallet itself paid for its own new token account is still its money, not SOL sold", () => {
  const row: TxRow = { signature: "SynOeRent", wallet: SPOT, label: "SPOT", type: "swap", blockTime: 1797600000, feeLamports: 5000, walletPaidFee: false,
    legs: [{ symbol: "SOL", deltaRaw: -(1_000_000_000n + RENT), gbp: -100.2 }, { symbol: "USDC", deltaRaw: 125_000_000n, gbp: 100 }], ownCreated: [[fakeAddress("FakeNewUsdcAcct"), Number(RENT)]] };
  const lot: TxRow = { ...row, signature: "SynLot", type: "deposit_from_exchange", blockTime: 1797500000, legs: [{ symbol: "SOL", deltaRaw: 5_000_000_000n, gbp: 500 }], ownCreated: undefined };
  const price: PriceAt = (t) => ({ gbp: t === "SOL" ? 100 : 0.8, source: "test" });
  const b = buildEvents([lot, row], [], price);
  const e = b.events.find((x) => x.signature === "SynOeRent")!;
  assert.deepEqual(e.disps.filter((d) => !d.id.endsWith(":fee")).map((d) => [d.token, d.qty]), [["SOL", 1_000_000_000]]);
});

/** A compressed NFT minted to the wallet by a stranger: the wallet is only named, nothing of ours changes. */
function spam(sig: string, programs: string[], signedByUs = false) {
  return fakeTx({ sig: fakeSignature(sig), feePayer: fakeAddress("FakeSpammer"), signers: signedByUs ? [SPOT] : [], others: [SPOT],
    instructions: programs.map((p) => ({ programId: p, data: "" })) });
}

test("no effect: only known Bubblegum spam that touches nothing of ours; another program, no Bubblegum, or our signature: unknown", () => {
  assert.equal(type(spam("SpamBgum", [BUBBLEGUM, PROGRAMS.system])).type, "no_effect");
  const other = type(spam("SpamOther", [BUBBLEGUM, fakeAddress("FakeUnlistedProgram")]));
  assert.equal(other.type, "unknown");
  assert.match(other.rule, /not on the spam list/);
  assert.match(type(spam("SpamNoBgum", [PROGRAMS.system])).rule, /no Bubblegum|only the network fee/);
  assert.notEqual(type(spam("SpamSigned", [BUBBLEGUM], true)).type, "no_effect");
});

test("no effect in the pool: listed, nothing booked; if anything of ours moved after all, it is held", () => {
  const base: TxRow = { signature: "SynNoEffect", wallet: SPOT, label: "SPOT", type: "no_effect", blockTime: 1797600000, feeLamports: 5000, walletPaidFee: false, legs: [] };
  const price: PriceAt = () => ({ gbp: 100, source: "test" });
  const b = buildEvents([base], [], price);
  assert.equal(b.noEffect.length, 1);
  assert.deepEqual(b.events.flatMap((e) => [...e.acqs, ...e.disps]), []);
  const moved = buildEvents([{ ...base, legs: [{ symbol: "SOL", deltaRaw: 1_000n, gbp: 0.0001 }] }], [], price);
  assert.ok(moved.events[0]!.incomplete, "a no-effect row that moved SOL was booked or passed");
});

test("a row stored as no effect under an older, wider rule is classified again: not known spam, so unknown", () => {
  const db = new Ledger(":memory:");
  db.upsertWallet(SPOT, "SPOT", "personal");
  const raw = spam("SpamOld", [fakeAddress("FakeUnlistedProgram")]);
  db.saveRaw(fakeSignature("SpamOld"), raw);
  db.saveTx(extract(raw, SPOT), { type: "no_effect", counterparty: null, counterpartyLabel: null, rule: "older rule", programs: [], notes: "" });
  assert.equal(recheckUnknowns(db, ctx), 1);
  assert.equal((db.db.prepare("SELECT type FROM classifications WHERE signature = ?").get(fakeSignature("SpamOld")) as { type: string }).type, "unknown");
});

test("each trade is priced from its own minute's stored price: a nearer row in the next minute is never used", () => {
  const db = new Ledger(":memory:");
  const T = 1797600000 - (1797600000 % 60);                     // a minute boundary
  db.savePrice({ ts: T + 60, solUsd: null, solGbp: 100, usdcGbp: 0.8, gbpUsd: null, source: `SOL_GBP=coinbase:SOL-GBP:1m@${T + 60} USDC_GBP=coinbase:USDC-GBP:1m@${T + 60}` });
  const at = priceLookup(db.db);
  assert.equal(at("SOL", T + 59), null, "a trade at 59 s past the minute used the next minute's row");
  assert.equal(at("SOL", T + 61)?.gbp, 100);
});
