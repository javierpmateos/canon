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
- **Demo**: a simulated chain in the browser running the real validator. No keys needed.
- **Devnet**: needs a running Yaci devnet.
- **Wallet (preprod)**: a CIP-30 wallet (Eternl, Lace…) against the deployed contracts. Put a Blockfrost preprod key in `app/.env`:

```bash
BLOCKFROST_PROJECT_ID=preprodXXXXXXXX   # or DEMETER_API_KEY=… for Demeter
```

The key stays on your machine: the dev server proxies chain queries, and the browser never sees it.

**Deploy to preprod** (needs `DEMETER_API_KEY` and a funded `MNEMONIC` in `off-chain/.env.local`, and `CARDANO_NETWORK=preprod` in `.env`):

```bash
just wallet          # the deployer's address and balance (fund it from the preprod faucet)
just deploy 100000   # launch Canon Settings with an initial index → deployments/preprod.json
just demo-lease      # originate a sample lease
just status          # index, settings and leases on chain
```

## Preprod deployment

| What | Value |
|---|---|
| Canon script hash = lease policy id | _filled in after deployment_ |
| Canon lease address | _filled in after deployment_ |
| Canon Settings policy id | _filled in after deployment_ |

Full details (Settings reference UTxO, launch transaction) are in
[`deployments/preprod.json`](deployments/preprod.json).

## Tests and security

- **142 Aiken tests.** 34 cover the paths a real lease takes and the exact
  edge of every rule. 78 are security tests: each attack starts from an accepted transaction and changes
  one thing (double satisfaction, foreign tokens, wrong recipient or stake
  key, back-dated windows, forged Settings, stale or zero index, recovery
  race…). The rest are the template's.
- **Mutation testing** (`just security-mutate`): every check in `canon.ak`
  and `logic.ak` is weakened in turn (165 mutants), and some test must fail.
  Every mutant that compiles is killed except 3, which are equivalent (no
  transaction can tell them apart). See [`SECURITY.md`](SECURITY.md).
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

## License

Apache-2.0 (declared in `on-chain/aiken.toml`).
