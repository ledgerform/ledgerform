// Stock perps in a wallet scoped "stock-perps": non-crypto derivatives, reported and flagged; crypto pools stay exact.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownWallets, stockPerpsLabels } from "./ledger/config.js";
import { matchAll } from "./pool/cgt.js";
import { buildEvents, type ManualRow, STOCK_PERP_FLAG, type TxRow } from "./pool/events.js";
import { poolVsHoldings, walletPnl } from "./pool.js";
import { dec, inc, ownedBy } from "./perps-testkit.js";
import { fakeAddress } from "./testkit.js";
/** Jupiter Perps events for a synthetic transaction (since per-position tracking, every perps transaction carries them). */
const pev = (...events: ReturnType<typeof inc>[]) => ({ perps: { events: ownedBy(W, events), errors: [] as string[] } });

const W = "FakeStocksWa11et111111111111111111111111";
const price = (t: string) => ({ gbp: t === "SOL" ? 40 : 0.8, source: "test" });
const lot: ManualRow = { id: "usdc-lot", kind: "acquisition", ts: 1797000000, asset: "USDC", amount: "100", costGbp: 80, location: "Example Exchange" };
let n = 0;
const tx = (o: Partial<TxRow>): TxRow => ({ signature: `FakeStk${String(n++).padStart(8, "0")}`, wallet: W, label: "STOCKS", type: "perps_open", blockTime: 1797600000,
  feeLamports: 5000, walletPaidFee: true, legs: [], ...o });
const deposit = tx({ type: "deposit_from_exchange", blockTime: 1797000100, walletPaidFee: false, legs: [{ symbol: "USDC", deltaRaw: 100_000_000n, gbp: 80 }] });
const open = tx({ legs: [{ symbol: "USDC", deltaRaw: -20_000_000n, gbp: -16 }, { symbol: "SOL", deltaRaw: -5000n, gbp: 0 }],
  ...pev(inc({ pos: "PosStk", sizeAfter: 40_000_000, sizeDelta: 40_000_000, mint: "SynStockMint" })) });
const close = (usdcBack: bigint, label = "STOCKS") => tx({ type: "perps_close", label, blockTime: 1797602000, walletPaidFee: false,
  legs: [{ symbol: "USDC", deltaRaw: usdcBack, gbp: Number(usdcBack) / 1e6 * 0.8 }],
  ...pev(dec({ pos: "PosStk", sizeAfter: 0, sizeDelta: 40_000_000, collBefore: 20_000_000, collAfter: 0, mint: "SynStockMint" })) });
const STOCK = new Set(["STOCKS"]);
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const check = (b: ReturnType<typeof buildEvents>) => {
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  for (const c of poolVsHoldings(r.pools, b.holdings)) assert.ok(c.ok, `${c.token} diff ${c.diff}`);
  return r;
};

test("stock-perp profit: collateral back is own cash; only the extra USDC is acquired; P&L reported and flagged", () => {
  const b = buildEvents([deposit, open, close(23_000_000n)], [lot], price, { stockPerps: STOCK });
  assert.deepEqual(b.errors, []);
  const ev = b.events.find((e) => e.kind === "stock_perp_close")!;
  assert.deepEqual(ev.disps, [], "no collateral disposal (the crypto rule is not applied)");
  assert.deepEqual(ev.acqs.map((a) => [a.token, a.qty]), [["USDC", 3_000_000]]);
  assert.equal(b.stockPerps.length, 1);
  near(b.stockPerps[0]!.pnlGbp, 2.4);
  assert.equal(b.stockPerps[0]!.note, STOCK_PERP_FLAG);
  assert.match(ev.note, /non-crypto derivative: separate treatment, adviser to confirm/);
  check(b);
});

test("stock-perp loss: the shortfall of collateral leaves the USDC pool at market value; P&L negative", () => {
  const b = buildEvents([deposit, open, close(15_000_000n)], [lot], price, { stockPerps: STOCK });
  assert.deepEqual(b.errors, []);
  const ev = b.events.find((e) => e.kind === "stock_perp_close")!;
  assert.deepEqual(ev.disps.map((d) => [d.token, d.qty]), [["USDC", 5_000_000]]);
  near(b.stockPerps[0]!.pnlGbp, -4);
  check(b);
});

test("the same pattern in a crypto wallet still uses the crypto collateral rule (no stock-perp flag)", () => {
  const b = buildEvents([deposit, tx({ ...open, label: "PERPS" }), close(23_000_000n, "PERPS")], [lot], price, { stockPerps: STOCK });
  assert.equal(b.stockPerps.length, 0);
  const ev = b.events.find((e) => e.kind === "perps_close")!;
  assert.equal(ev.disps.find((d) => !d.id.endsWith(":fee"))!.qty, 20_000_000);   // collateral disposed of at close
  check(b);
});

test("P&L by wallet separates crypto realised gains from stock-perp P&L", () => {
  const b = buildEvents([deposit, open, close(23_000_000n)], [lot], price, { stockPerps: STOCK });
  const r = matchAll(b.events.flatMap((e) => e.acqs), b.events.flatMap((e) => e.disps));
  const pnl = walletPnl(b.events, r.rows, b.stockPerps, "2020-01-01", "2099-12-31");
  near(pnl.stocks.get("STOCKS")!, 2.4);
  assert.ok(!pnl.crypto.has("STOCKS") || Math.abs(pnl.crypto.get("STOCKS")!) < 0.01, "only fee-level crypto gains in STOCKS");
});

test("wallet config: 'scopes' is not a wallet; stock-perps labels are read from it", () => {
  // made-up addresses that decode to 32 bytes, as a real address does (the config check now requires it)
  const cfg = { stocks: fakeAddress("FakeStocksWa11et"), perps: fakeAddress("FakePerpsWa11et"), spot: fakeAddress("FakeSpotWa11et"), dca: fakeAddress("FakeDcaWa11et"),
    owners: { stocks: "personal" }, scopes: { _comment: "x", stocks: "stock-perps" } };
  assert.equal(ownWallets(cfg)[cfg.stocks], "STOCKS");
  assert.deepEqual([...stockPerpsLabels(cfg)], ["STOCKS"]);
});
