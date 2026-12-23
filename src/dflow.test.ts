// DFlow aggregator swaps (program DF1ow4ts…), synthetic data: made-up wallets, signatures and round amounts.
// A wallet-signed, two-sided swap is a "swap"; anything else stays "unknown" for review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, type Context } from "./ledger/classify.js";
import { PROGRAMS, USDC_MINT, WSOL_MINT } from "./ledger/config.js";
import { extract } from "./ledger/extract.js";
import { DCA, PERPS, SPOT, fakeAddress, fakeSignature, tokenTransfer } from "./testkit.js";

const VENUE = fakeAddress("FakeVenueAmm");
const POOL = fakeAddress("FakePoo1Authority");
const USER_ATA = fakeAddress("FakeUserUsdcAta");
const POOL_ATA = fakeAddress("FakePoo1UsdcAta");
const FEE = 5000;
const ctx: Context = { own: { [PERPS]: "PERPS", [SPOT]: "SPOT", [DCA]: "DCA" }, exchanges: {}, recurringSigners: [],
  dustMaxLamports: 10_000, dcaOrders: new Map() };

let n = 0;
/** One wallet swapping through DFlow: the wallet's SOL lamports pre/post and its USDC balance pre/post. */
function dflowTx(o: { signed?: boolean; sol: [number, number]; usdc: [number, number]; ix?: unknown[]; programs?: string[] }) {
  const keys = [{ pubkey: SPOT, signer: o.signed ?? true }, { pubkey: USER_ATA }, { pubkey: POOL_ATA }, { pubkey: POOL }];
  const tb = (f: 0 | 1) => [{ accountIndex: 1, owner: SPOT, mint: USDC_MINT, uiTokenAmount: { amount: String(o.usdc[f]), decimals: 6 } }];
  const progs = (o.programs ?? [PROGRAMS.dflowAggregator, VENUE]).map((programId) => ({ programId, accounts: [], data: "" }));
  return {
    slot: 1, blockTime: 1_800_000_000, version: 0,
    transaction: { signatures: [fakeSignature(`FakeDF1ow${++n}`)], message: { accountKeys: keys.map((k) => ({ pubkey: k.pubkey, signer: !!k.signer })), instructions: [...progs, ...(o.ix ?? [])] } },
    meta: { err: null, fee: FEE, preBalances: [o.sol[0], 0, 0, 0], postBalances: [o.sol[1], 0, 0, 0], preTokenBalances: tb(0), postTokenBalances: tb(1),
      innerInstructions: [], logMessages: ["Program log: Instruction: Swap", "Program log: Instruction: UnwrapSol"] },
  };
}

test("DFlow: USDC -> SOL, wallet signed -> swap, DFlow first in programs with the venue", () => {
  const tx = dflowTx({ sol: [100_000_000, 1_600_000_000], usdc: [100_000_000, 0],
    ix: [tokenTransfer(USER_ATA, POOL_ATA, USDC_MINT, 100_000_000n, SPOT)] });
  const c = classify(extract(tx, SPOT), ctx);
  assert.equal(c.type, "swap", c.rule);
  assert.equal(c.rule, "DFlow aggregator, wallet signed");
  assert.deepEqual(c.programs, [PROGRAMS.dflowAggregator, VENUE]);
  assert.match(c.notes, /SOL \+1500000000/);
  assert.match(c.notes, /EPjFWd… -100000000/);
});

test("DFlow: SOL -> USDC (SOL given beyond the fee) -> swap", () => {
  const tx = dflowTx({ sol: [2_000_000_000, 1_000_000_000 - FEE], usdc: [0, 50_000_000] });
  assert.equal(classify(extract(tx, SPOT), ctx).type, "swap");
});

test("DFlow: only the fee moved -> unknown for review, not a swap", () => {
  const tx = dflowTx({ sol: [100_000_000, 100_000_000 - FEE], usdc: [5_000_000, 5_000_000] });
  const c = classify(extract(tx, SPOT), ctx);
  assert.equal(c.type, "unknown");
  assert.equal(c.rule, "DFlow aggregator, not a two-sided swap");
});

test("DFlow: wallet did not sign -> not classed as the wallet's swap", () => {
  const tx = dflowTx({ signed: false, sol: [100_000_000, 1_600_000_000], usdc: [100_000_000, 0] });
  assert.notEqual(classify(extract(tx, SPOT), ctx).type, "swap");
});

test("Jupiter rule unchanged: a Jupiter aggregator swap is still labelled Jupiter", () => {
  const tx = dflowTx({ programs: [PROGRAMS.jupiterAggregator, VENUE], sol: [100_000_000, 1_600_000_000], usdc: [100_000_000, 0] });
  assert.equal(classify(extract(tx, SPOT), ctx).rule, "Jupiter aggregator, wallet signed");
});

test("unwrapped wSOL nets to zero and is not counted as a leg", () => {
  const tx = dflowTx({ sol: [100_000_000, 1_600_000_000], usdc: [100_000_000, 0] });
  const x = extract(tx, SPOT);
  assert.ok(!x.movements.some((m) => m.mint === WSOL_MINT));
  assert.equal(classify(x, ctx).type, "swap");
});
