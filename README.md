<p align="center"><img src="docs/canon-banner.jpg" alt="Canon: financial lease tokenization" width="560"></p>

# Canon

**Financial leases on Cardano, fixed or indexed to inflation.**

A company that needs a tractor, a truck or a machine often leases it: it pays
installments and, at the end, buys the asset for a residual price or gives it
back. Canon puts that contract on chain. Each lease is one UTxO that enforces
the schedule, arrears, default and its cure, and the purchase option. The
lessor's position is a native token, and **Canon Market** lets anyone buy it
from a listing in one transaction that also redirects the installments to the
buyer, so a portfolio of leases can be financed by investors. AI agents can
find, price and screen those positions through Canon's MCP server and hand a
person a link to buy one: originate, collect, trade, exit.

Installments can be **indexed** to a published index (for example Argentina's
UVA inflation unit), so the lessor keeps their real value in high-inflation
economies. That is where leasing matters most and where on-chain settlement
saves the most.

Built solo for the Cardano DevX Hackathon (December 2026).

**Try it in the browser, nothing to install:** [javierpmateos.github.io/canon](https://javierpmateos.github.io/canon/)
(demo mode: a simulated chain running the real validator; with Lace or Eternl set to preprod, the real contracts on preprod; English, Spanish and Portuguese).

**Explainer video (70 s):** [English](https://javierpmateos.github.io/canon/video/canon-en.mp4) · [Español](https://javierpmateos.github.io/canon/video/canon-es.mp4) · [Português](https://javierpmateos.github.io/canon/video/canon-pt.mp4) (also on the app's start screen).

## Business model

Canon is the platform for tokenized financial leasing on Cardano: originate,
collect, trade, exit. It earns **1% of every sale of a lessor position** on
its market, a fee the `market` validator enforces on chain (`fee_bps = 100`
to a treasury). An origination fee, a hosted service for leasing companies,
the index feed and premium analytics for agents are on the roadmap, not in
the code. Argentina comes first: its leasing portfolio was US$ 927 million in
September 2026, 49.2% of it with SMEs, and indexed credit there already uses UVA.
Sources, assumptions and a scenario table in
[`docs/business.md`](docs/business.md); the pitch deck is
[`docs/pitch/canon-pitch.pdf`](docs/pitch/canon-pitch.pdf).

## Team

- **Javier Mateos** ([@javierpmateos](https://github.com/javierpmateos)), Mar del Plata, Argentina. Author of ERC-8348 (Financial Lease) for Ethereum, merged as Draft into [ethereum/ERCs](https://github.com/ethereum/ERCs/pull/1907).

## How it works

```
 lessee ──Originate──▶ ┌──────────── lease UTxO (script) ────────────┐
                       │ deposit + state token                       │
 lessor token ◀────────│ datum: terms, legal ref, paid, default flag │
 (tradable)            └──────────────────────────────────────────────┘
                          │ Pay (anyone) ──▶ installment to payout
                          │ DeclareDefault / Terminate (lessor token)
                          │ Purchase / Return (lessee, at the end)
 Canon Settings ──────────┘ (reference input: index, observation times,
 (contracts-library)          originations switch)
```

- **One validator**, `canon`, mints the two tokens of each lease and guards
  the lease UTxO. The full rules are in [`spec/canon.md`](spec/canon.md).
- **contracts-library Settings** publishes the index and an originations
  switch through its propose/apply timelock. Leases read it as a reference
  input. Pausing stops new leases but never payments.
- **Default is explicit and curable.** Arrears are automatic. The lessor
  declares default only after the grace period, and the lessee cures it by
  paying everything due. Termination needs a further delay.
- **Prepayment is the originator's choice.** A lease may let installments be
  paid ahead at any time, or only from a window before each due date
  (`prepay_window`, zero = from the due date). The window is only a floor:
  overdue installments can always be paid. A fixed window also makes the cash
  flows a buyer of the lessor token acquires predictable.
- **Late fees and a deadline for the purchase option.** A lease may carry a
  late fee (`late_fee`), indexed like the installment and owed with any
  installment paid after its grace; lateness is judged at the transaction's
  upper bound, so it cannot be dodged by back-dating. It may also give the
  lessee a deadline to buy or return after the last installment
  (`option_window`): once it passes, the lessor may close a fully paid lease
  and keep the deposit, which secures the asset's return (`Expire`).
- **Payment-path liveness.** No default while the index is stale or unusable,
  nor during a recovery grace after it comes back. A lessee who could not pay
  is never defaulted for it. These are the rules adopted for ERC-8348 in
  ethereum/ERCs PR #2140, here checked on chain.
- **Selling the lessor position in one transaction.** Buying the lessor token
  alone would hand over the lessor's rights while the installments kept going
  to the seller. `buyLessorPosition` (off-chain) does the sale atomically: the
  buyer pays the price, receives the token and becomes the payout through
  `SetPayout`, in one transaction both parties sign. It needs no validator
  change, and the devnet test sells a lease to a third wallet, whose payout
  then receives the next (late) installment, and which then closes the lease
  as its new lessor. The buyer builds the transaction, so the seller runs
  `checkLessorSale` before co-signing: it refuses any extra input, collateral
  or withdrawal of the seller's and any price short of the agreed one.
- **Why eUTxO fits.** A lease is a self-contained object with its own state
  and value. Payments to different leases never contend. The lessor token
  makes positions composable with any wallet, DEX or vault, with no approvals.

### The index oracle

Like any real-world asset on chain, an indexed lease depends on a number from
outside the chain: the adjustment index (UVA, CER, CPI or a rate), which the
Settings administrator publishes with the time it was observed. The
administrator is trusted for that value, and [`SECURITY.md`](SECURITY.md)
declares it as such. The contract limits what a late or wrong oracle can do:

- **Fail-safe when late.** While the index is older than the lease's
  tolerance, payments still work with the last published value, but no one
  can declare default or terminate. After an outage, a grace period of half
  the tolerance gives the lessee time to pay at the new index first.
- **No zero index.** An index of zero cannot be used to pay, to default or to
  terminate.
- **Auditable.** Every value and its observation time is published on chain,
  and lease amounts are computed from it by the validator, rounded up to the
  lovelace.
- **Timelocked changes.** Settings applies a proposal only after its
  `applyDelay`, so a publication can be reviewed before it takes effect. The
  preprod demo uses a delay of 0.

Next steps: feed the index from a Cardano oracle network such as Orcfax
reading the official source (the BCRA publishes UVA and CER daily), move the
administrator to a multisig of lessors, and cap the change between two
publications.

### Secondary market

The holder of a lessor token can **list** it at a price, and **anyone** can
buy it without the seller's action. The `market` validator
(`on-chain/validators/market.ak`, rules in [`spec/market.md`](spec/market.md))
holds each listing as a UTxO with exactly one lessor token and accepts:

- **Buy** only while the lease is live (its state token is at the Canon
  script, spent or referenced), with at least `price − fee` to the seller's
  `pay_to` and the fee, `price × fee_bps / 10000`, to the treasury. Both
  outputs are tagged with the listing's own reference, so one payment settles
  one listing and cannot pass for a Canon installment.
- **Cancel** only with the seller's authorisation (a signature, or withdraw-0
  for a script, through contracts-library `authorization`).

The listing is not at the Canon script, so the token in it counts as the
lessor's presence: the off-chain `buy` uses that to `SetPayout` the lease to
the buyer in the same transaction, and the buyer collects the next
installment. The fee is a deployment parameter: 100 bps (1%) on preprod.
After the independent review by an AI agent (M1–M7 in [`SECURITY.md`](SECURITY.md)) a Buy
also requires a fee rate between 0 and 100%, a price not in a Canon token,
exactly one Canon token in the listing, and no burn of the lease's state token
in the same transaction.
Off-chain, `off-chain/src/market.ts` lists, cancels and buys, and
`off-chain/src/valuation.ts` prices a position (remaining flows, present
value, IRR, risk flags) for the app's investor view and the MCP server.

In the app, the **Market** tab lists positions with the ask, the fee, the
buyer's contractual IRR, the present value at 10/20/40% and risk flags; a
lessor sells from the lease card, and a buyer buys in one click. In demo mode a
second "Investor" wallet lives in the same browser, so the whole cycle runs
with no wallet: originate, pay, list, buy as the investor, and watch the next
installment reach the investor. A link `#market/<txHash>-<index>` opens one
listing; the MCP server hands those links to people.

## Run it

Requirements: [just](https://github.com/casey/just), Node 22+, Aiken 1.1.24.
Optional: [Yaci DevKit](https://devkit.yaci.xyz) (`npm i -g @bloxbean/yaci-devkit`) for the devnet tests.

```bash
just build       # on-chain (blueprint) → off-chain → devnet
just test        # Aiken tests, off-chain unit tests, then a Yaci devnet with the full lease lifecycle
just frontend    # web app on http://localhost:5173 (see below)
```

**Frontend.** `just frontend` creates `app/.env` from `app/.env.example`.
Three modes:
- **Demo**: a simulated chain in the browser running the real validator. No keys needed. Also
  published on [GitHub Pages](https://javierpmateos.github.io/canon/) by `.github/workflows/pages.yml`.
- **Devnet**: needs a running Yaci devnet.
- **Wallet (preprod)**: a CIP-30 wallet (Eternl, Lace…) against the deployed contracts. On GitHub Pages it goes through the `/chain` relay of the hosted Canon server (see `mcp/README.md`), which holds the key. Locally, put a preprod provider key in `app/.env`, either Demeter's Blockfrost-compatible port (recommended by the organizers) or Blockfrost:

```bash
DEMETER_API_KEY=blockfrostXXXXXXXX      # or BLOCKFROST_PROJECT_ID=preprodXXXXXXXX
```

The key stays on your machine: the dev server proxies chain queries, and the browser never sees it.

A lease is originated by both parties: the lessee signs the terms and the
lessor signs too and receives the lessor token. In the app the lessor is your
own wallet; with the library, a lessor elsewhere co-signs the built
transaction (`built.sign({ signers: lessorWallet })`).

In every mode, each lease card shows the transaction's anatomy before you sign
and an **investor view**: what the lessor token still collects and, for a
price you enter, its annualized return (real, for indexed leases). A new lease
can carry the SHA-256 of the signed agreement, computed in the browser; the
file is never uploaded. Without a file the demo hashes the form's fields,
which identifies the terms but not a signed contract.

**Deploy to preprod** (needs `DEMETER_API_KEY` and a funded `MNEMONIC` in `off-chain/.env.local`, and `CARDANO_NETWORK=preprod` in `.env`):

```bash
just wallet          # the deployer's address and balance (fund it from the preprod faucet)
just deploy 100000   # launch Canon Settings with an initial index → deployments/preprod.json
just demo-lease      # originate a sample lease
just status          # index, settings and leases on chain
just market-deploy   # write the market block (offline: params, script hash and address)
just demo-listing <leaseId> <priceLovelace>   # list a lessor position you hold
just market-status   # listings, each with its quote (IRR, present value, risk)
just market-buy <txHash#index>                # buy one (and become its payout)
```

**For AI agents.** `just mcp` runs a read-only [MCP](https://modelcontextprotocol.io)
server over the deployed protocol: an agent can list leases, read one with its
schedule at today's index, price the lessor token (IRR) and explain the rules
to a user before they sign. On the market it lists every position with its
IRR, present value and risk flags (`canon_market`), explains exactly what a
purchase does (`canon_market_listing`), screens for an investor (for example
"over 25% a year in ada, no arrears": `canon_screen`) and returns a link that
opens the listing in the app, where the person signs. It never signs or submits. `just mcp-http` serves
it over HTTP, `render.yaml` hosts it for free, and `just test-mcp` tests every
tool. **It is live, reading preprod:** connect any MCP client to
`https://canon-mcp-urmd.onrender.com/mcp` (for example
`claude mcp add --transport http canon https://canon-mcp-urmd.onrender.com/mcp`). The free service
sleeps when idle, so the first call can take about a minute. See
[`mcp/README.md`](mcp/README.md).

### Repository layout

The `cardano-init` scaffold (`on-chain/`, `off-chain/`, `devnet/`,
`blueprint/`, `spec/`, the `Justfile`s and `AGENTS.md`) is unchanged in shape;
these folders were added:

| Folder | What it holds |
|---|---|
| `app/` | The web app behind `just frontend` (Vite + React); `app/.env.example` |
| `deployments/` | Preprod addresses and policy ids written by `just deploy` |
| `security/` | Mutation testing (`mutate.py`) and its reports for Canon and the market (the differential fuzzers are in `app/security/`) |
| `mcp/` | A read-only MCP server so an AI agent can read leases and explain them (`mcp/README.md`); `render.yaml` hosts it |
| `docs/` | The business model (`business.md`), the pitch deck and demo script (`pitch/`, built by `pitch/build.py`) and images for this README |
| `.github/workflows/` | CI on every push (Aiken tests, the blueprint rebuilt and compared with the committed one, off-chain, MCP, app build, both fuzzers), the GitHub Pages app, and the keep-awake ping of the hosted MCP server |

Where each hackathon requirement lives: validators in
`on-chain/validators/canon.ak` and `on-chain/lib/canon/`, the market in
`on-chain/validators/market.ak` and `on-chain/lib/market/`, their tests in
`on-chain/validators/*.test.ak`, the devnet end-to-end test in
`off-chain/src/canon.integration.test.ts`, the frontend in `app/`, the
preprod addresses and policy ids in the table below, and the pre-existing
components at the end of this file.

## Preprod deployment

| What | Value |
|---|---|
| Canon script hash = lease policy id | [`3d87d97c76c96664581a0e8a13b89ba76ef06091859954c906a9575b`](https://preprod.cardanoscan.io/tokenPolicy/3d87d97c76c96664581a0e8a13b89ba76ef06091859954c906a9575b) |
| Canon lease address | [`addr_test1wq7c0ktuwmykvezcrg8g5yacnwnkaurqjxzej4xfq654wkcjrj4d3`](https://preprod.cardanoscan.io/address/addr_test1wq7c0ktuwmykvezcrg8g5yacnwnkaurqjxzej4xfq654wkcjrj4d3) |
| Canon Settings policy id (contracts-library) | [`96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2`](https://preprod.cardanoscan.io/tokenPolicy/96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2) |
| Canon Settings address | [`addr_test1wzttusf76ztsuatkycjxwn3ka9n2wpkpejfgnty7gafnr5sp2eyug`](https://preprod.cardanoscan.io/address/addr_test1wzttusf76ztsuatkycjxwn3ka9n2wpkpejfgnty7gafnr5sp2eyug) |
| Settings launch (initial index 100000) | [`a73e43e6…9de9`](https://preprod.cardanoscan.io/transaction/a73e43e6cbf23555c66220dd49508cc3606859ff284e6347e2421a93047c9de9) |
| Demo lease `5270b2bd…7ee3` originated (both sign; prepayment window of 60 days, late fee 0.5 ada after a 5-day grace, 30 days to buy or return after the last installment) | [`2b88e474…435c`](https://preprod.cardanoscan.io/transaction/2b88e474ba1c1652c726297526b7d7f0e746a96ef5d91e30653f4b164371435c) |
| Installment 1 paid from the CLI, inside the window | [`44af3c1c…6b4a`](https://preprod.cardanoscan.io/transaction/44af3c1c0b90aa2f3bd98e165bd850b73244720a94fce09275587e22d7986b4a) |
| Installment 2 paid with Lace from the app on GitHub Pages, through the hosted `/chain` relay; the lease stays active at 2/3, and installment 3 is payable only once its window opens (14 Dec 2026, 00:03 UTC) | [`c2d06b82…aafa`](https://preprod.cardanoscan.io/transaction/c2d06b82371421f117e5406334e5f58518bd5d1aa5a519208f525354d643aafa) |

**Canon Market on preprod** (parameters: the Canon policy above, a 1% fee,
the treasury at the Settings owner's key; `just market-deploy` computes them
offline from this file):

| What | Value |
|---|---|
| Market script hash | `c08ba25b1faba043c2ca6e62bae353cb96f68bea8ea16a6cb63208cb` |
| Market address (listings) | [`addr_test1wrqghgjmr746qs7zefhx9whr209eda5ta282z6nvkceq3jc289akc`](https://preprod.cardanoscan.io/address/addr_test1wrqghgjmr746qs7zefhx9whr209eda5ta282z6nvkceq3jc289akc) |
| Treasury (1% of each sale) | [`addr_test1vz8wzuyrc784d3z2a3gsqyf2p6ff9qkrurxmg4jdcvk6x9c0385qr`](https://preprod.cardanoscan.io/address/addr_test1vz8wzuyrc784d3z2a3gsqyf2p6ff9qkrurxmg4jdcvk6x9c0385qr) |
| First listing: the lessor position of the demo lease `5270b2bd…7ee3` at 5 ada | [`780837…728b`](https://preprod.cardanoscan.io/transaction/780837343745a26fd3a8b44529cc290c3269543e28054557dfcc2701a4d5728b) |
| First sale: the buyer pays 4.95 ada to the seller (plus the ada locked with the token) and the 0.05 ada fee to the treasury, raised to the ledger's minimum of about 1.06 ada for that output, and takes the lessor token, in one transaction. Seller, buyer and treasury are keys of the same test wallet, which already was the lease's payout, so this sale references the lease instead of spending it with `SetPayout` (the atomic `SetPayout` is exercised in `off-chain/src/market.offline.test.ts` and the market fuzzer) | [`2c65c66d…cb40`](https://preprod.cardanoscan.io/transaction/2c65c66d4ebc4c0a705ac5eaae146005d08d747c0ecb7870616503eaa1e5cb40) |

A spending script needs no transaction to exist, so these values are computed,
not deployed by a transaction. The first listing and sale above were made with
`just demo-listing` and `just market-buy`; listings and sales on preprod are recorded in
`market.listings` of [`deployments/preprod.json`](deployments/preprod.json).

The validator was redeployed six times: after the independent review (R1,
R2), for two-party origination (R5), for the prepayment window, for R6, for
the late fee and the purchase-option deadline, and for R7, see
[`SECURITY.md`](SECURITY.md). The same Settings serve the current validator.
The earlier ones, at policies `12eb92f7…beec`, `ed2feaca…99e0`,
`0fa85c25…4f24`, `c960ae7a…140b`, `7d8d8334…38e0` and `2baaf7c8…7749`, each with a demo lease paid twice, are superseded and kept in
`deployments/preprod.json` for the record.

Full details (Settings seed UTxO, admin key hash) are in
[`deployments/preprod.json`](deployments/preprod.json). The app in wallet
mode reads this file, so it opens on the deployed protocol.

## Tests and security

- **347 Aiken tests: 214 for Canon, 103 for Canon Market, 30 from the
  template.** Aiken's summary reports 4010 checks, because each property
  counts its 100 generated cases. The market's: 14 behaviour, 28 attacks,
  12 that run the market and Canon validators on the same transaction (the
  atomic purchase accepted; every way to get the lessor's authority without
  paying refused), 12 properties, and 37 from an independent AI-agent review (M1–M7 in
  [`SECURITY.md`](SECURITY.md)). Mutation testing kills all 38 market mutants
  that compile, and a differential fuzzer ran 380 random market histories with
  2,992 tampered transactions, all rejected. Canon's tests: 34 cover the paths a real lease takes and the exact
  edge of every rule. 25 are property-based: each runs on generated cases and
  shrinks any failure to the smallest counterexample (exact indexation, any
  underpayment rejected, liveness monotone in the window…). 78 are security
  tests: each attack starts from an accepted transaction and changes one
  thing (double satisfaction, foreign tokens, wrong recipient or stake key,
  back-dated windows, forged Settings, stale or zero index, recovery race…).
  22 come from two reviews (below), 2 from a third (R6) and 6 from a fourth (R7, a currency no output can carry). 13 pin the prepayment window, including a
  late payment that tries to look on time through a wide validity interval.
  25 pin the late fee and the purchase-option deadline (a fee dodged through
  the lower bound, a lessor closing one millisecond early, a stranger
  closing). 9 spend two leases in one transaction: each payment counts for its
  own lease only, a lessor token authorises only its own lease, swapped datums
  and moved deposits are refused.
- **Independent review.** A separate AI agent that had not written the code
  reviewed the validator with the same fixtures. It found one serious hole:
  the lessor could set a payout address no ledger output can carry, making
  every payment impossible, and then default the lessee. It also found a
  hardening issue and five checks no test guarded. A second review noted that
  the lessee alone chose where the lessor token went, so origination is now
  two-party: the lessor signs and receives the token. All are fixed or
  covered, each with a test that fails without the fix. See R1–R7 in
  [`SECURITY.md`](SECURITY.md).
- **Mutation testing** (`just security-mutate`): every check in `canon.ak`
  and `logic.ak` is weakened in turn (204 mutants), and some test must fail.
  Every mutant that compiles is killed except 4, which are equivalent (no
  transaction can tell them apart). See [`SECURITY.md`](SECURITY.md).
- **Lifecycle fuzzing** (`just security-fuzz-canon`): random leases and random
  sequences of payments, defaults, terminations, purchases, returns and index
  updates, with time jumps aimed at the edge of each rule, run against the
  compiled validator. An independent model written from the spec predicts
  every verdict and the lease after it. Default and termination windows are
  sent raw, bypassing the off-chain checks, so the validator alone decides.
  Every honest payment is paired with tampered ones that must fail, payments
  aimed before a lease's prepayment window must fail too, and
  token conservation is checked after every step (one state token while the
  lease lives, none after; the lessor token stays one). No disagreement in
  40 runs (about 500 actions).
- **Off-chain unit tests**, written as vectors shared with the Aiken tests
  (lease ids, indexation, liveness gate).
- **Devnet integration test** on Yaci: two parties, the full lifecycle
  (default → cure → completion → purchase, and default → termination), with
  the second lease under a prepayment window.
- **Browser end-to-end** in demo mode, against the compiled validator.

## Building with cardano-init

I wrote ERC-8348, the financial-lease standard for Ethereum, and rebuilt it
natively on Cardano in three days on the hackathon's tooling. Notes for the
people who make it:

- **What carried the build.** The `cardano-init` scaffold (blueprint as the
  on-chain/off-chain contract, `.env` as the seam, `just` recipes per
  component) let each part be built and tested on its own. The throwaway Yaci
  devnet made a real end-to-end test cheap. `AGENTS.md` kept AI-assisted work
  inside the scaffold's rules. contracts-library Settings gave Canon its index
  and origination switch without writing an admin contract.
- **Version pair.** The scaffold pins `contracts-library-aiken` v0.1.0 with
  `@contracts-library/meshjs` 0.2.0, while the library releases both at the
  same version. It works for Settings today; a matching pair would avoid the
  question (see [`SECURITY.md`](SECURITY.md), *Versions*).
- **Devnet faucet.** Two integration tests topping up at once made the faucet
  fail ("Topup failed"). Running test files one at a time and retrying each
  top-up fixed it.
- **Template gift card.** Running the security suite on it found two ways to
  lose funds permanently (T-F1, T-F2 in [`SECURITY.md`](SECURITY.md)), each
  with a test. Worth fixing before someone copies the pattern.

## Pre-existing components

Declared as the rules ask. Everything under `on-chain/lib/canon`,
`on-chain/lib/market`, `on-chain/validators/canon*`, `on-chain/validators/market*`,
`off-chain/src/canon*`, `off-chain/src/market*`, `off-chain/src/yield*`,
`off-chain/src/valuation*`, `app/src/ui/CanonPanel.tsx`, `app/src/ui/Market.tsx`,
`app/src/contract/`, `app/security/canon-lifecycle-fuzz.ts`,
`app/security/market-fuzz.ts`, `mcp/`, `spec/canon.md`, `spec/market.md`,
`docs/` and `deployments/` was written during the hackathon.

- **cardano-init template** (commit `00648f6`): the project skeleton, the gift
  card and vesting examples, and their Settings integration. Kept as is.
- **App shell and security suite** (commit `f8de938`): my own reusable kit,
  prepared before the hackathon. It includes the React/Vite shell with
  demo/devnet/wallet modes, the in-browser SimChain, the transaction anatomy
  view, `security/mutate.py` (extended during the hackathon) and the
  vesting fuzzer.
- **Design**: the lease model follows ERC-8348 (Financial Lease), an Ethereum
  standard draft I authored. No Solidity code was reused. The Cardano version
  is a new implementation for eUTxO.

AI assistants were used during development.

## Next steps

- **An external audit before mainnet**, and a co-signing flow in the app for
  a lessor with its own wallet (the library already supports it).
- **The index from a verifiable feed** (a Cardano oracle such as Orcfax
  reading the official UVA and CER series), with a multisig publisher and a
  cap on each change.
- **Canon Market in use**: it is built (see *Secondary market* above) and
  its first listing and sale ran on preprod. Next: sales between different
  wallets from the app, then the external audit of `market` together with
  `canon`.
- **The lessor token as a regulated asset**: transfer rules (CIP-113
  programmable tokens) for portfolios sold under the CNV's tokenization
  regime.
- **A CIP** for on-chain financial leases, following ERC-8348, and the
  prepayment window proposed back to ERC-8348 ("implementations MAY restrict
  payment of installments not yet due to a window fixed at origination;
  overdue installments MUST remain payable").
- **Early payoff** as a lease term (today an installment paid ahead is paid
  in full, with no discount).
- **Agents**: `Pay` is open to anyone, so a servicing agent can pay
  installments on schedule from a treasury. The read-only MCP server (`mcp/`)
  already lets an agent read leases and explain them; next, tools that build
  an unsigned transaction for the user's wallet to review and sign.

## License

Apache-2.0, see [`LICENSE`](LICENSE). Pre-existing components keep their own licenses.
