<p align="center"><img src="docs/canon-banner.jpg" alt="Canon: financial lease tokenization" width="560"></p>

# Canon

**Financial leases on Cardano, fixed or indexed to inflation.**

A company that needs a tractor, a truck or a machine often leases it: it pays
installments and, at the end, buys the asset for a residual price or gives it
back. Canon puts that contract on chain. Each lease is one UTxO that enforces
the schedule, arrears, default and its cure, and the purchase option. The
lessor's position is a native token that can be sold, so a portfolio of
leases can be financed by investors.

Installments can be **indexed** to a published index (for example Argentina's
UVA inflation unit), so the lessor keeps their real value in high-inflation
economies. That is where leasing matters most and where on-chain settlement
saves the most.

Built solo for the Cardano DevX Hackathon (December 2026).

**Try it in the browser, nothing to install:** [javierpmateos.github.io/canon](https://javierpmateos.github.io/canon/)
(demo mode: a simulated chain running the real validator; English, Spanish and Portuguese).

## Team

- **Javier Mateos** ([@javierpmateos](https://github.com/javierpmateos)), Mar del Plata, Argentina. Author of ERC-8348 (Financial Lease) for Ethereum.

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
- **Payment-path liveness.** No default while the index is stale or unusable,
  nor during a recovery grace after it comes back. A lessee who could not pay
  is never defaulted for it. These are the rules adopted for ERC-8348 in
  ethereum/ERCs PR #2140, here checked on chain.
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

## Run it

Requirements: [just](https://github.com/casey/just), Node 20+, Aiken 1.1.24.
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
- **Wallet (preprod)**: a CIP-30 wallet (Eternl, Lace…) against the deployed contracts. Put a preprod provider key in `app/.env`, either Demeter's Blockfrost-compatible port (recommended by the organizers) or Blockfrost:

```bash
DEMETER_API_KEY=blockfrostXXXXXXXX      # or BLOCKFROST_PROJECT_ID=preprodXXXXXXXX
```

The key stays on your machine: the dev server proxies chain queries, and the browser never sees it.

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
```

### Repository layout

The `cardano-init` scaffold (`on-chain/`, `off-chain/`, `devnet/`,
`blueprint/`, `spec/`, the `Justfile`s and `AGENTS.md`) is unchanged in shape;
these folders were added:

| Folder | What it holds |
|---|---|
| `app/` | The web app behind `just frontend` (Vite + React); `app/.env.example` |
| `deployments/` | Preprod addresses and policy ids written by `just deploy` |
| `security/` | Mutation testing (`mutate.py`) and its latest report |
| `docs/` | Images for this README |
| `.github/workflows/` | Publishes the demo mode to GitHub Pages |

Where each hackathon requirement lives: validators in
`on-chain/validators/canon.ak` and `on-chain/lib/canon/`, their tests in
`on-chain/validators/*.test.ak`, the devnet end-to-end test in
`off-chain/src/canon.integration.test.ts`, the frontend in `app/`, the
preprod addresses and policy ids in the table below, and the pre-existing
components at the end of this file.

## Preprod deployment

| What | Value |
|---|---|
| Canon script hash = lease policy id | [`ed2feaca268f469210567c28d41693825c7408684c5a466930a399e0`](https://preprod.cardanoscan.io/tokenPolicy/ed2feaca268f469210567c28d41693825c7408684c5a466930a399e0) |
| Canon lease address | [`addr_test1wrkjl6k2y685dyss2e7z34qkjwp9caqgdpx953nfxz3encqtkun97`](https://preprod.cardanoscan.io/address/addr_test1wrkjl6k2y685dyss2e7z34qkjwp9caqgdpx953nfxz3encqtkun97) |
| Canon Settings policy id (contracts-library) | [`96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2`](https://preprod.cardanoscan.io/tokenPolicy/96be413ed0970e75762624674e36e966a706c1cc9289ac9e475331d2) |
| Canon Settings address | [`addr_test1wzttusf76ztsuatkycjxwn3ka9n2wpkpejfgnty7gafnr5sp2eyug`](https://preprod.cardanoscan.io/address/addr_test1wzttusf76ztsuatkycjxwn3ka9n2wpkpejfgnty7gafnr5sp2eyug) |
| Settings launch (initial index 100000) | [`a73e43e6…9de9`](https://preprod.cardanoscan.io/transaction/a73e43e6cbf23555c66220dd49508cc3606859ff284e6347e2421a93047c9de9) |
| Demo lease `0af7b789…5e2e` originated | [`3c6fa848…8b9b`](https://preprod.cardanoscan.io/transaction/3c6fa848c7a012b28ac41b96e06c3a9c27e4dc9f2d4511ab5a5a892592148b9b) |
| Demo lease: installment 1 paid (CLI) | [`cb5c9458…67f5`](https://preprod.cardanoscan.io/transaction/cb5c94587a104e390b1a5a3eb07c9c63ac9b06619649275d84f8fecbab3d67f5) |
| Demo lease: installment 2 paid (Lace, from the app) | [`2e026679…90b8`](https://preprod.cardanoscan.io/transaction/2e0266798e3c9fce535473e0faf253433b31917de9701c360dc38968d0d590b8) |

The validator was redeployed after the independent review (R1 and R2 in
[`SECURITY.md`](SECURITY.md)). The same Settings serve the fixed validator.
The earlier one, at policy `12eb92f7…beec` with a demo lease paid twice, is
superseded and kept in `deployments/preprod.json` for the record.

Full details (Settings seed UTxO, admin key hash) are in
[`deployments/preprod.json`](deployments/preprod.json). The app in wallet
mode reads this file, so it opens on the deployed protocol.

## Tests and security

- **172 Aiken tests.** 34 cover the paths a real lease takes and the exact
  edge of every rule. 15 are property-based: each runs on generated cases and
  shrinks any failure to the smallest counterexample (exact indexation, any
  underpayment rejected, liveness monotone in the window…). 78 are security
  tests: each attack starts from an accepted transaction and changes one
  thing (double satisfaction, foreign tokens, wrong recipient or stake key,
  back-dated windows, forged Settings, stale or zero index, recovery race…).
  15 come from an independent review (below). The other 30 are the
  template's. Aiken's summary reports 1657 checks, because each property
  counts its 100 generated cases.
- **Independent review.** A separate agent that had not written the code
  audited the validator with the same fixtures. It found one serious hole:
  the lessor could set a payout address no ledger output can carry, making
  every payment impossible, and then default the lessee. It also found a
  hardening issue and five checks no test guarded. All are fixed or covered,
  each with a test that fails without the fix. See R1–R4 in
  [`SECURITY.md`](SECURITY.md).
- **Mutation testing** (`just security-mutate`): every check in `canon.ak`
  and `logic.ak` is weakened in turn (180 mutants), and some test must fail.
  Every mutant that compiles is killed except 3, which are equivalent (no
  transaction can tell them apart). See [`SECURITY.md`](SECURITY.md).
- **Lifecycle fuzzing** (`just security-fuzz-canon`): random leases and random
  sequences of payments, defaults, terminations, purchases, returns and index
  updates, with time jumps aimed at the edge of each rule, run against the
  compiled validator. An independent model written from the spec predicts
  every verdict and the lease after it. Default and termination windows are
  sent raw, bypassing the off-chain checks, so the validator alone decides.
  Every honest payment is paired with tampered ones that must fail, and
  token conservation is checked after every step (one state token while the
  lease lives, none after; the lessor token stays one). No disagreement in
  40 runs (about 450 actions).
- **Off-chain unit tests**, written as vectors shared with the Aiken tests
  (lease ids, indexation, liveness gate).
- **Devnet integration test** on Yaci: two parties, the full lifecycle
  (default → cure → completion → purchase, and default → termination).
- **Browser end-to-end** in demo mode, against the compiled validator.

## Pre-existing components

Declared as the rules ask. Everything under `on-chain/lib/canon`,
`on-chain/validators/canon*`, `off-chain/src/canon*`, `app/src/ui/CanonPanel.tsx`,
`app/src/contract/canon.ts`, `spec/canon.md` and `deployments/` was written
during the hackathon.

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

- **Two-party origination**, with the lessor signing as well (see *Accepted by
  design* in [`SECURITY.md`](SECURITY.md)), and an external audit before mainnet.
- **The index from a verifiable feed** (a Cardano oracle such as Orcfax
  reading the official UVA and CER series), with a multisig publisher and a
  cap on each change.
- **The lessor token as a regulated asset**: an atomic assignment that moves
  the token and the payout together, and transfer rules (CIP-113 programmable
  tokens) for portfolios sold under the CNV's tokenization regime.
- **A CIP** for on-chain financial leases, following ERC-8348.
- **Agents**: `Pay` is open to anyone, so a servicing agent can pay
  installments on schedule from a treasury.

## License

Apache-2.0 (declared in `on-chain/aiken.toml`).
