// Ingestion + classification on synthetic transactions (made-up addresses, signatures and amounts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { NATIVE_SOL, ownWallets, PROGRAMS, USDC_MINT } from "./ledger/config.js";
import { extract } from "./ledger/extract.js";
import { DCA, EXCHANGE, fakeAddress, fakeSignature, fakeTx, PERPS, RECURRING_SIGNER, solTransfer, SPOT, STRANGER, tokenTransfer } from "./testkit.js";

const own = { [SPOT]: "SPOT", [PERPS]: "PERPS", [DCA]: "DCA" };
const ctx = (): Context => ({ own, exchanges: { [EXCHANGE]: { label: "Example Exchange", confirmed: true } },
  recurringSigners: [RECURRING_SIGNER], dustMaxLamports: 10_000, dcaOrders: new Map() });
const classifyTx = (tx: ReturnType<typeof fakeTx>, wallet: string) => classify(extract(tx, wallet), ctx());

test("extract: SOL delta, token deltas by owner, transfers, signers and instruction names", () => {
  const usdcAcc = fakeAddress("FakeUsdcAcc"), exUsdcAcc = fakeAddress("FakeExUsdcAcc");
  const tx = fakeTx({ sig: fakeSignature("Ext"), feePayer: EXCHANGE, others: [SPOT, usdcAcc, exUsdcAcc, PROGRAMS.token],
    tokens: [{ index: 2, owner: SPOT, mint: USDC_MINT, pre: 0n, post: 50_000_000n }, { index: 3, owner: EXCHANGE, mint: USDC_MINT, pre: 900_000_000n, post: 850_000_000n }],
    instructions: [tokenTransfer(exUsdcAcc, usdcAcc, USDC_MINT, 50_000_000n, EXCHANGE)], logs: ["Program log: Instruction: TransferChecked"] });
  const x = extract(tx, SPOT);
  assert.deepEqual(x.movements.map((m) => [m.mint, m.delta]), [[USDC_MINT, 50_000_000n]]);
  assert.deepEqual(x.transfers.map((t) => [t.from, t.to, t.amount]), [[EXCHANGE, SPOT, 50_000_000n]]);
  assert.equal(x.walletSigned, false);
  assert.deepEqual(x.instructionNames, ["TransferChecked"]);
});

test("deposit from a configured exchange address", () => {
  const tx = fakeTx({ sig: fakeSignature("Dep"), feePayer: EXCHANGE, others: [SPOT, PROGRAMS.system],
    solPre: { [SPOT]: 0n }, solPost: { [SPOT]: 250_000_000n }, instructions: [solTransfer(EXCHANGE, SPOT, 250_000_000n)] });
  const c = classifyTx(tx, SPOT);
  assert.equal(c.type, "deposit_from_exchange");
  assert.equal(c.counterpartyLabel, "Example Exchange");
});

test("transfer between two own wallets is internal (never a disposal)", () => {
  const tx = fakeTx({ sig: fakeSignature("Int"), feePayer: SPOT, others: [PERPS, PROGRAMS.system],
    solPre: { [SPOT]: 1_000_000_000n, [PERPS]: 0n }, solPost: { [SPOT]: 899_995_000n, [PERPS]: 100_000_000n },
    instructions: [solTransfer(SPOT, PERPS, 100_000_000n)] });
  assert.equal(classifyTx(tx, SPOT).type, "internal_transfer");
  assert.equal(classifyTx(tx, PERPS).type, "internal_transfer");
});

test("Jupiter aggregator swap signed by the wallet", () => {
  const acc = fakeAddress("FakeSpotUsdc");
  const tx = fakeTx({ sig: fakeSignature("Swap"), feePayer: SPOT, others: [acc, PROGRAMS.jupiterAggregator],
    solPre: { [SPOT]: 1_000_000_000n }, solPost: { [SPOT]: 1_099_990_000n },
    tokens: [{ index: 1, owner: SPOT, mint: USDC_MINT, pre: 20_000_000n, post: 10_000_000n }],
    instructions: [{ programId: PROGRAMS.jupiterAggregator }] });
  assert.equal(classifyTx(tx, SPOT).type, "swap");
});

test("Jupiter Perps instruction names: open, close, TP/SL, limit place and request cancel", () => {
  const perps = (names: string[], sol: bigint) => fakeTx({ sig: fakeSignature(names.join("")), feePayer: PERPS, others: [PROGRAMS.jupiterPerps],
    solPre: { [PERPS]: 1_000_000_000n }, solPost: { [PERPS]: 1_000_000_000n + sol }, instructions: [{ programId: PROGRAMS.jupiterPerps }],
    logs: names.map((n) => `Program log: Instruction: ${n}`) });
  assert.equal(classifyTx(perps(["CreateIncreasePositionMarketRequest", "IncreasePosition4"], -200_000_000n), PERPS).type, "perps_open");
  assert.equal(classifyTx(perps(["InstantDecreasePosition2"], 210_000_000n), PERPS).type, "perps_close");
  assert.equal(classifyTx(perps(["InstantCreateTpsl"], -2_000_000n), PERPS).type, "perps_tpsl");
  assert.equal(classifyTx(perps(["InstantCreateLimitOrder"], -200_000_000n), PERPS).type, "perps_limit_place");
  assert.equal(classifyTx(perps(["ClosePositionRequest3"], 200_000_000n), PERPS).type, "perps_request_cancel");
  assert.equal(classifyTx(perps(["DecreasePosition4", "ClosePositionRequest3"], 1n), PERPS).type, "perps_close");
});

test("Recurring (DCA) deposit is learned as an order; unsolicited dust is flagged; failed tx is fee only", () => {
  const order = fakeAddress("FakeOrderAcc"), dcaUsdc = fakeAddress("FakeDcaUsdc"), orderUsdc = fakeAddress("FakeOrderUsdc");
  const dep = fakeTx({ sig: fakeSignature("Dca"), feePayer: DCA, signers: [order, RECURRING_SIGNER], others: [order, RECURRING_SIGNER, dcaUsdc, orderUsdc],
    tokens: [{ index: 3, owner: DCA, mint: USDC_MINT, pre: 50_000_000n, post: 0n }, { index: 4, owner: order, mint: USDC_MINT, pre: 0n, post: 50_000_000n }],
    instructions: [tokenTransfer(dcaUsdc, orderUsdc, USDC_MINT, 50_000_000n, DCA)] });
  const c = classifyTx(dep, DCA);
  assert.equal(c.type, "dca_deposit");
  assert.equal(c.learnedOrder?.account, order);

  const dust = fakeTx({ sig: fakeSignature("Dust"), feePayer: STRANGER, others: [SPOT, PROGRAMS.system],
    solPre: { [SPOT]: 1_000_000_000n }, solPost: { [SPOT]: 1_000_000_001n }, instructions: [solTransfer(STRANGER, SPOT, 1n)] });
  assert.equal(classifyTx(dust, SPOT).type, "dust_spam");

  const failed = fakeTx({ sig: fakeSignature("Fail"), feePayer: SPOT, err: { InstructionError: [0, "Custom"] },
    solPre: { [SPOT]: 1_000_000_000n }, solPost: { [SPOT]: 999_995_000n } });
  assert.equal(classifyTx(failed, SPOT).type, "fee_only");
});

test("wallet config: any lower-case key is a wallet labelled by its upper-cased key; bad entries refused", () => {
  const own2 = ownWallets({ spot: SPOT, perps: PERPS, owners: { spot: "personal" }, _note: "comment" });
  assert.deepEqual(Object.values(own2).sort(), ["PERPS", "SPOT"]);
  assert.throws(() => ownWallets({ spot: "not-an-address" }), /not a Solana address/);
  assert.throws(() => ownWallets({ Spot2: SPOT }), /lower-case letters/);
  assert.throws(() => ownWallets({ spot: SPOT, again: SPOT }), /already listed/);
  assert.throws(() => ownWallets({ owners: {} }), /no wallets/);
  assert.equal(NATIVE_SOL, "SOL");
});
