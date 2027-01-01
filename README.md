# Ledgerform

Ledgerform works out UK gains and losses from a Solana wallet. Give it your public wallet address and it reads your
transactions, applies HMRC's matching rules for individuals and shows how each figure was worked out. It never asks for
a private key or recovery phrase, and it can't move your coins. It's still being tested, so please don't use the results
on a tax return. You need to be comfortable using a terminal.

Ledgerform is a trading name of JonAdamLabs Ltd, a company registered in England and Wales (company number 17643901).

> **For individuals only.** Ledgerform applies HMRC's capital gains matching rules for **individuals**: same-day,
> then the 30-day rule, then the Section 104 pool (HMRC Cryptoassets Manual CRYPTO22200 onwards). **Do not use it for
> a company.** Companies match differently: same day, then acquisitions in the nine days before a disposal, then the
> pool (HMRC CRYPTO41350). Ledgerform applies only the rules for individuals (CRYPTO22200). Wallets and manual entries
> marked `business:<entity>` are refused. The same notice is printed first on screen and in every report (the ledger
> summary, the CGT report and its CSV: the first line of the CSV is this notice, not data). Each Xero journal's
> description says "UK individual CGT rules" straight after its reference.

Turns the public on-chain history of your Solana wallets into a GBP ledger, applies UK capital gains matching
rules for individuals, and exports the result to Xero as **draft** manual journals, one per event, in a Xero
**demo** organisation.

> Not tax advice. The pooling engine implements the UK matching rules for individuals as described in
> HMRC's Cryptoassets Manual (CRYPTO22200 onwards), but some treatments (perpetual futures collateral, network
> fees paid in tokens, rewards) are working assumptions. Have an adviser review them before relying on the output.

## Pipeline

```
Solana (public RPC, read-only)
  -> ingest: transactions for your configured wallets          src/ledger/solana.ts, extract.ts
  -> classify: transfers, exchange deposits, swaps, DCA,        src/ledger/classify.ts
     Jupiter order-engine swaps, Jupiter Perps (open / close / TP-SL / limit / cancel), dust,
     small unrequested receipts, known spam with no effect, fees
  -> value in GBP: Coinbase 1-minute candles (Kraken's when       src/ledger/prices.ts
     Coinbase has none), each trade from its own minute
  -> reconcile: ledger balances == on-chain balances, exactly    src/ledger.ts, ledger/reconcile.ts
  -> CGT events: acquisitions and disposals per token            src/pool/events.ts
  -> matching: same-day, then 30-day, then Section 104 pool      src/pool/cgt.ts
  -> one DRAFT manual journal per event                          src/xero/event-journals.ts
  -> Xero demo organisation only                                 src/xero-export-events.ts
```

## Safety properties

- **Read-only on chain.** Public addresses and a public RPC only. No private keys, no signing.
- **Drafts only.** Journals are created with status `DRAFT`; nothing is ever posted, edited or deleted.
- **Demo organisations only.** The exporter refuses to write unless exactly one organisation is connected, it is
  on the allow list in `src/xero-export-events.ts`, and Xero reports it as a demo company (`IsDemoCompany`).
- **No duplicates on a re-run.** Each journal's narration starts with a reference built from the transaction
  signature (or the manual entry id); references already in Xero are skipped, so running again does not write a
  journal twice. If the demo company is reset, none of the references are there any more, so the next `--commit`
  writes every journal again as a new draft.
- **Changed check.** A dry run compares every journal already in Xero with the current build and reports
  differences. `--commit --adjust "reason"` adds one dated correcting draft instead of editing anything; it is refused
  while any event is held, and never reverses part of an earlier correction. A sale-at-open journal waits ("needs a
  correction first") while its trade's close is already in Xero as booked before the sale-at-open treatment, until
  that close plus the corrections naming it equals the current build.
- **Individuals only.** Each wallet and manual entry has an owner. Only `personal` is accepted; anything marked
  `business:<entity>` stops the pooling with an error that says why.
- **Your secrets stay outside the repo.** Xero credentials and tokens live in `~/.ledgerform/` (mode 600).
- **Basic commit gate.** `--commit` is refused, before Xero is contacted, while the pool does not match the holdings,
  the latest ledger run's balance check against the chain did not pass (or there is no run), or there is an error not
  tied to a held event. A dry run shows the gate's answer.
- **Not yet built (run with care):** there is no lock, so never run two exports at once; there is no local record of
  what was written, so a draft deleted in Xero is written again by the next `--commit`; and the Xero accounts and
  tracking options the export needs are created without asking.

## First run

Requires Node.js 22.13 or later (it uses the built-in `node:sqlite`, which earlier versions do not have). Check with
`node --version`. Nothing here needs Xero.

1. Install and check: `npm install`, then `npm test` (every test should pass; no network needed).
2. Your wallets: `cp config/wallets.example.json config/wallets.json`, then replace each example address with one of
   your own **public** wallet addresses. The example addresses are made up and are refused by name. Each lower-case key
   becomes the wallet's label (e.g. `"main"` becomes `MAIN`); remove the keys you do not need and keep `owners` in step.
3. Exchanges: `cp config/counterparties.example.json config/counterparties.json`. Its one exchange entry is a made-up
   example: replace it with the address your exchange sends withdrawals from (from the exchange's own withdrawal
   records), or empty the list (`"exchanges": {}`). Until you mark an entry `"confirmed": true`, the ledger summary
   reminds you to check it.
4. Read your wallets: `npm run build && npm run ledger`. This reads your public history, classifies and values each
   transaction, and checks every balance against the chain ("Reconciliation PASS"). Run it again at any time: it only
   adds what is new.
5. Anything bought or sold off chain (on an exchange, or for pounds): write it in `config/manual-entries.json` (format
   below) and add it with `npm run ledger -- --add-manual config/manual-entries.json`.
6. The report: `npm run pool` writes the CGT report to `data/reports/` (Markdown and CSV) and prints it.

## Xero (optional, Demo Company only)

1. In Xero, open the Demo Company (UK) (My Xero, then Try the Demo Company).
2. Create your own app at developer.xero.com (auth code with PKCE, redirect `http://localhost:5051/callback`).
3. Create `~/.ledgerform/xero.env` with mode 600 containing `XERO_CLIENT_ID=<your app's client id>`.
4. `npm run xero:login` and tick **only** the Demo Company on the consent screen.
5. `npm run xero:export` (dry run: shows the journals it would create and any changed ones).
6. `npm run xero:export -- --commit` creates the draft journals.

## Accounting treatment (v1)

| Event | Journal (one per event) |
|---|---|
| Purchase from your own money (manual entry) | Dr token holdings at cost, Cr suspense (funds introduced) |
| Swap (a disposal) | Dr token received at market value, Cr token given at pooled cost, gain/loss balances |
| Perps open paid in another coin (the program swaps it into the collateral coin) | the coin paid in is sold at the open, for the market value of the collateral received after the swap fee; that collateral joins the pool at the same value (accountant to confirm) |
| Perps close (full or partial) | Cr the position's collateral released, at pooled cost; Dr tokens received at market value; gain/loss balances |
| Network / exchange fee paid in tokens | small disposal at market value; cost booked to gain/loss |
| Asset swapped on another chain (manual `swap_out` + `swap_in` sharing a `reference`) | one journal: Dr token in at value, Cr token out at pooled cost, gain/loss balances |
| DCA order fill (inside the order's escrow) | like a swap: Dr output token at value, Cr input token at pooled cost, gain/loss balances |
| Sponsored swap (a sponsor lends the wallet SOL, the wallet swaps, then repays the sponsor) | one journal on the swap: the loan and its repayment are not disposals; the sponsor's fee is a small SOL disposal and a cost of the swap; rent returned in the repayment is added to the swap's proceeds (adviser to confirm) |
| Small unrequested SOL receipt (above the dust limit, under 0.001 SOL; the wallet neither signed nor paid) | Dr SOL holdings at market value, Cr suspense (personal funds); not a disposal |
| Manual sale for pounds (kind `sale_gbp`, e.g. coins sold for pounds on a payment app) | Dr suspense (personal funds) with the pounds received, Cr token at pooled cost, gain/loss balances |
| Jupiter order-engine swap (the wallet signs, a relayer pays the fee, a maker fills) | like a swap; rent the wallet paid for its own new token accounts stays its own money |
| Known spam with no effect (e.g. a compressed NFT minted to the wallet) | no journal: listed, nothing booked |
| Transfers between own wallets, exchange deposits, collateral posted, TP/SL rents, limit place/cancel, DCA escrow funding/withdrawal | no journal (not disposals) |

Same-day rule: all of a day's disposals of a token are matched together, as HMRC requires; the day's result is then
shared back to each disposal by quantity for its cost and by its own proceeds for its proceeds, so each disposal keeps
what it received and agrees with its own journal.

Holdings are carried at pooled cost per token, so the holdings accounts equal the Section 104 pool cost
(within line rounding).

**Coins pooled:** SOL (and wSOL), USDC, and BTC, ETH and USDT (the coins Jupiter Perps uses), each by its exact Solana
mint (src/pool/coins.ts); any other version of a coin (a different mint) is not pooled. BTC, ETH and USDT are priced
from Coinbase one-minute GBP candles only, and a trade whose own rate is more than 1% from that price is held. Their
Xero holding accounts are created only when a journal to be written uses one.

**Perps collateral** in any pooled token (SOL, USDC, BTC, ETH, USDT) is not disposed of when posted. It is tracked per position and
per trade from Jupiter Perps' own events (read with Ledgerform's description of their layout, src/ledger/perps-events.ts).
At a close, the collateral it releases is treated as disposed of for the market value of everything received back,
less the network fee, and the tokens received are acquired at market value. A partial close releases the share of
collateral its event reports, and the payout must equal that collateral plus the result less fees (to $0.01), or the
close is held. A keeper filling a request opens or adds to the position from the collateral the request held. Money
held by limit orders and requests is tracked per order and coin, and must come back in full when the order closes.
Rent on the wallet's own token accounts (e.g. its wrapped SOL account) created in a perps transaction stays the
wallet's own money, including when the account is closed later. Collateral withdrawals return the token.
*v1 assumption, for adviser review.*

**GBP values.** Each coin in a swap or close is valued from the GBP value stored with that movement, used only if the
Coinbase 1-minute candle behind it is within 10 minutes of the transaction, or else from the stored price nearest to
it, if that is within 10 minutes. Missing prices are fetched again on each ledger run (within a time limit).

**Held, not guessed.** If any part of a swap, DCA fill or perps close cannot be valued (a coin the engine does not
pool, or no price within 10 minutes), nothing is booked for it: it is an **error**, the event is marked "incomplete:
needs review", and no Xero journal is written for it, for any later event in the same coin, or for disposals of that
coin on the same day or in the 30 days before. Totals that depend on a held event are marked **PROVISIONAL** in the
report, the CSV (a status column) and the export, with the reason. A manual exchange fee or a network fee that cannot
be valued is held the same way. POL is never given a market price: record its GBP value on the manual entry. A real
value of zero (a liquidation, where nothing comes back) is not incomplete.

**No effect** is only for known spam: no wallet of ours signed it, no balance of ours changed, and every program in it
is on the known spam list (src/ledger/config.ts) with Bubblegum among them. Anything else that touches nothing of
ours stays unknown and is flagged. Stored unknowns, no-effect rows and order-engine swaps are judged again on every
run.

**Checks that stop a run passing quietly:** a close with no matched collateral (a partial close, a missing open, an
unsupported pattern) is reported as an **error**. These are **held** (an error, no journal, and later events in the
same coin wait): a coin the engine does not pool moving together with a pooled coin (SOL, USDC, BTC, ETH, USDT, POL), or in any perps
transaction; an unknown transaction that moved a pooled coin (incl. a Jupiter order-engine transaction that is not
exactly one coin out and one different coin in, or where any of the coin given comes back up on an account of ours);
a transaction classified as no effect in which something of ours moved after all; an unrecognised DCA escrow transaction; an escrow fill
without both an input and an output; a sponsored loan or repayment whose swap is missing; a manual entry without its
cost, its proceeds or the reference linking a swap's two legs; a perps transaction whose events cannot be read, a
position another wallet owns, a payout that does not add up, or order money that does not all come back (these hold
SOL, USDC and every coin the wallet has posted as collateral or order money); at a sale at open, SOL leaving the wallet
beyond the swap that is not the rent of accounts the transaction created, or collateral swapped into a coin the
engine does not pool. A coin the engine does not pool moving on its own, and
an unknown transaction that moved nothing of the pooled coins, are listed as **warnings** (spam, airdrops). Every run also
checks pooled quantity per token against everything owned (wallet balances, custodial lots, amounts in positions,
requests and DCA escrow), within dust tolerance; a mismatch is an error.

## Configuration

- `config/wallets.json`: each lower-case key is a wallet (its upper-cased key is the label used for tracking);
  `owners` maps label to `personal`. A wallet marked `business:<entity>` is refused (individuals only).
  `scopes` marks special wallets: `"<key>": "stock-perps"` means perps in that wallet are stock perps, which are
  non-crypto derivatives: each settlement is reported with its P&L and flagged "separate treatment, adviser to confirm".
  The crypto collateral rule is not applied to them; only the USDC moving in and out is pooled.
- `config/counterparties.json`: exchange withdrawal addresses (label them from the exchange's own records) and
  Jupiter Recurring co-signers.
- Manual entries: see "Manual entries" below.
- `LEDGER_DB=/path/to/copy.db` runs the ledger, the pool and the export on that database instead of
  `data/ledger.db` (e.g. a copy). The export's commit gate checks the same database it exports.
- Small unrequested receipts are booked with no alert; more than 5 in a UK day, or over 0.001 SOL in a day in all, is
  a warning. Stored unknown transactions are classified again on every run, so a newer rule applies to them.
- `config/accepted.json` (optional; copy `config/accepted.example.json`): unknown transactions you have checked, by
  full signature, with a reason. One that moved nothing (no coin, no fee paid by the wallet, not an escrow transaction)
  is then listed as accepted instead of as a warning; an entry for one that moved something is ignored and flagged.
  No file means an empty list; a badly formed one is treated as empty, with a warning.

## Manual entries

Coins bought, sold or held off chain (on an exchange, sold for pounds, moved on another chain) are recorded by hand in a
JSON list; `config/manual-entries.example.json` is a made-up example. `--add-manual` checks every entry first and adds
all of them or none: any problem is listed by entry id and field, and nothing is added. Adding the same id again
updates that entry. In the report and in Xero, manual entries are shown under the label **CUSTODIAL** (coins held by
someone else, such as an exchange, rather than in one of your wallets).

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | any text, unique (e.g. `"buy-1"`) |
| `owner` | yes | `"personal"` (individuals only) |
| `kind` | yes | `acquisition` (bought), `disposal` (sold or spent, with its value), `sale_gbp` (sold for pounds: the pounds go to personal funds), `swap_out` / `swap_in` (the two legs of a swap on another chain, sharing a `reference`), `fee` or `other` (a fee: paid in a coin it is a small disposal at the market price; paid in pounds, asset `"GBP"`, it is recorded but is not a cryptoasset event) |
| `ts` | yes | when, as whole Unix seconds (e.g. `1790000000`) |
| `asset` | yes | the coin, e.g. `"SOL"`, `"USDC"`, `"POL"` |
| `amount` | yes | a string; positive for coins received, negative for coins given (e.g. `"2"`, `"-1.5"`) |
| `cost_gbp` | for `acquisition`, `swap_in` | what the coins cost, in pounds, as a string (e.g. `"150.00"`); leave out, or `null`, where it does not apply |
| `consideration_gbp` | for `disposal`, `sale_gbp`, `swap_out` | what was received, in pounds, as a string |
| `location` | yes | where the coins were (e.g. `"Example Exchange"`) |
| `reference` | for `swap_out`, `swap_in` | the same text on both legs |
| `linked_deposits` | no | signatures of on-chain deposits that came from this purchase (run `npm run ledger` first, so they are in the ledger) |

## Tests

`npm test` builds and runs the whole suite on synthetic data (made-up addresses, signatures and amounts). No
network access or Xero connection is needed. Covered:

- ingestion and classification of each transaction type, incl. small unrequested receipts and unknowns classified
  again; Jupiter order-engine fills (the leftover check and the wrapped SOL remainder); known Bubblegum spam only as
  "no effect";
- BTC, ETH and USDT by exact mint and decimals, and the 1% rate check; a sale for pounds to personal funds;
- each matching rule: same-day priority, 30-day incl. the day-31 boundary, Section 104 average;
- the perps collateral and escrow rules, per position (partial closes, keeper fills, orders, own-account rent, held
  transactions);
- reading Jupiter Perps events from their byte layout (made-up events): each field read back exactly, and an unknown
  event, a different length or a changed pinned byte refused;
- journal balancing and the demo-only guard;
- a new user's first steps: Xero tracking options from your own wallet labels (a wallet called `main`), the basic
  commit gate, a newly found order escrow judged again in the same run, all-or-nothing manual entries (and the example
  file), and clear messages for a made-up address or a report run before the ledger;
- the changed check and corrections.

## Limits

- A sponsored swap is linked only when every rule holds and exactly one match exists: the repayment returns the exact
  loan to the sponsor, with at most one fee of up to 0.001 SOL (to the sponsor, or to one other address, which is
  noted for review) and at most 0.005 SOL of rent back; anything else stays as classified on its own.
- Opening balance: when several SOL movements share a wallet's first recorded slot, the balance before them is worked
  out from how they chain (each starts where another ended). If they do not form one chain, the reconciliation for
  that wallet fails and the summary says so.
- Solana only; SOL, wSOL, USDC, BTC, ETH and USDT pooled from chain data. Assets held on other chains (e.g. POL) can be pooled from
  manual entries (`acquisition`, `disposal` with proceeds, linked `swap_out`/`swap_in`); their chains are not read. Jupiter Perps and Jupiter Recurring patterns are recognised,
  as are wallet-signed swaps routed through the Jupiter or DFlow aggregators;
  other protocols show up as `unknown` for review (held if they moved a pooled coin).
- Jupiter Recurring (DCA) orders: the order's escrow is synced as a sub-account of its wallet, so each fill is a dated
  disposal of the input and acquisition of the output; funding, withdrawals and cancels are own-account transfers.
  Both fill shapes are recognised: a keeper fill whose output is unwrapped from the escrow to the wallet, and an
  aggregator-route fill co-signed by the escrow whose output reaches the wallet by an account close. A closed escrow
  token account's rent coming back is an own-account transfer. Jupiter may reuse an escrow keypair for a later order;
  it stays the same sub-account. Escrows already registered survive a reclassify.
  Order terms (cycles, frequency, price range) are off-chain and are not read; an escrow transaction that is not a
  fill, funding or withdrawal is reported as an error.
- Perps collateral (any pooled token) is treated as disposed at close for what comes back; network fees are small
  disposals and an incidental cost of the swap or close they belong to. Both need adviser confirmation.
- A close of a position opened before the ledger's records (no open seen) is reported as an error.
- GBP prices come from Coinbase 1-minute candles; when Coinbase has no candle for that minute, Kraken's 1-minute candle
  is used instead (Kraken keeps only about the last 12 hours of them). A price more than 10 minutes from the transaction
  is never used:
  the event is held for review instead (see Held, not guessed above).
- UK rules for individuals only. Companies match differently: same day, then acquisitions in the nine days before a
  disposal, then the pool (HMRC CRYPTO41350). Ledgerform applies only the rules for individuals (CRYPTO22200);
  wallets marked as a business are refused.

## Licence

Apache License 2.0. Copyright 2026 JonAdamLabs Ltd. See `LICENSE` and `NOTICE`.
