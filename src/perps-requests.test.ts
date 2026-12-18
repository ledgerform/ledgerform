import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { PROGRAMS } from "./ledger/config.js";
import type { Extracted } from "./ledger/extract.js";

const W = "FakePerpsWa11et11111111111111111111111111";
const ctx: Context = { own: { [W]: "PERPS" }, exchanges: {}, recurringSigners: [], dustMaxLamports: 10_000, dcaOrders: new Map() };
const tx = (names: string[], solDelta: bigint): Extracted => ({
  signature: "sig", wallet: W, slot: 1, blockTime: 1, version: "0", status: "ok", feeLamports: 5000n, feePayer: W,
  walletSigned: true, signers: [W], programs: [PROGRAMS.jupiterPerps], instructionNames: names,
  movements: [{ mint: "SOL", delta: solDelta } as never], transfers: [],
});
const oracle = ["UpdateManyWithPythLazer", "VerifyMessage", "UpdateAgPrice2"];

test("InstantCreateLimitOrder is a limit-order placement, not unknown", () => {
  assert.equal(classify(tx([...oracle, "InstantCreateLimitOrder"], -200005000n), ctx).type, "perps_limit_place");
});

test("ClosePositionRequest3 alone is a request cancel/refund, not a position close", () => {
  assert.equal(classify(tx(["ClosePositionRequest3"], 199995000n), ctx).type, "perps_request_cancel");
});

test("a real decrease/close is still perps_close, even with a request close in the same tx", () => {
  assert.equal(classify(tx([...oracle, "InstantDecreasePosition2"], 210000000n), ctx).type, "perps_close");
  assert.equal(classify(tx(["DecreasePosition4", "ClosePositionRequest3"], 1n), ctx).type, "perps_close");
});
