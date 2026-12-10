# Security

This project includes a small, reusable security suite for Cardano validators. The method is my own audit framework, written for EVM bug bounties and adapted here to the eUTxO model:

| Framework phase | What it is here | Where |
|---|---|---|
| Phase 3: targeted scenarios | Each test states an attacker hypothesis and its impact. `attack_*` tests must be rejected; `finding_*` tests document behaviour that is accepted. | `on-chain/validators/giftcard_security.test.ak` |
| Phase 4: invariant fuzzing | Random sequences of actions run against the **compiled** validator, with invariants checked after every step. | `app/security/vesting-fuzz.ts` (part B) |
| Differential testing | The off-chain library's own checks are compared with what the on-chain validator accepts, at random and at boundary times. A disagreement means one of the two has a bug. | `app/security/vesting-fuzz.ts` (part A) |
| Phase 5: verification | Mutation testing: weaken each check in turn and expect at least one test to fail. | `security/mutate.py` |

Run it:

```bash
just security             # attack tests + mutation testing + vesting fuzz
just security-mutate      # about 5 min; writes security/mutation-report.md
just security-fuzz 7 100  # seed 7, 100 differential runs
```

## Results

Versions: cardano-init 0.6.1 `--contracts-library`, Aiken 1.1.24, contracts-library-aiken 0.1.0, `@contracts-library/meshjs` 0.2.0, Mesh 2.0.1. December 2026.

| Check | Result |
|---|---|
| Gift card + Settings attack scenarios | 23 security tests plus the template's 7: **30/30 pass** |
| Mutation score, `giftcard.ak` | **100%** (28/28 mutants killed), including dropping `!settings.pause_protocol` |
| Vesting attacks (11 tampered transactions) | All rejected **by the script**. An untampered control transaction built with the same code is accepted. |
| Vesting invariants I1–I5 | Held for every seed tried (20261210, 1, 2), with claim times that include millisecond noise |
| Differential, claims (A1) | 40/40 accepted on-chain. Against 0.1.0 the same test scored **0/40** (F3). |
| Differential, cancel boundary (A2) | **One disagreement** (F4) |

## Findings

**F1. Gift card: burning does not require redeeming (design; permanent loss).**
The `gift_card` policy accepts `Burn` in a transaction that does not spend the gift UTxO. Burning does not read the Settings, so it is accepted even while the protocol is paused. The policy is one-shot, so the token can never be minted again, and `redeem` requires burning it. If the token is burned some other way (a wallet's "burn" button, a script), the gift stays locked forever.
Tests: `finding_burn_without_redeem_is_accepted`, `finding_burn_accepted_while_protocol_paused`.
*Fix idea:* have the Burn branch also require an input from the redeem address.

**F2. Gift card: one burn unlocks every UTxO at the redeem address (design + off-chain; permanent loss).**
`redeem` ignores its datum and its own input. A single burn satisfies it for every UTxO at that address, such as a top-up or a second payment by mistake. A redeem transaction that spends only one of them is also accepted, and after the burn the others can never be spent. The template's `redeemGiftCard` spends exactly one UTxO.
Test: `finding_one_burn_unlocks_every_utxo_at_the_address`.

**F3. ContractsLibrary 0.1.0: `buildClaimTx` built partial claims the validator rejected (off-chain; liveness). Fixed in 0.2.0.**
The builder rounded the validity bound *down* to the start of the slot, but it computed the remainder using the exact time in milliseconds. The validator uses the slot start, so it required a slightly larger remainder than the builder left. The differential test found this without prior knowledge: 0/40 claims were accepted, short by between a few thousand lovelace and about 3 ADA. In 0.2.0, `claimParts` rounds `validFrom` *up* to a slot start. Part A1 is now the regression test for that fix: 40/40 accepted.

**F4. ContractsLibrary 0.2.0: `cancelParts` accepts `validFrom == recoveryTime`, which the validator rejects (off-chain; off-by-one).**
The off-chain guard is `if (validFrom < recoveryTime) throw`, while the validator requires `validFrom > recoveryTime`. The library's README also says "must be > recoveryTime".
- **When it happens:** when `recoveryTime` falls exactly on a slot start. On preprod and mainnet slots are 1 s, so this is any `recoveryTime` that is a whole second. In that case the transaction is valid from exactly `recoveryTime`, and the script rejects it.
- **What it looks like:** the library builds a cancel the chain will not accept, and the user sees a script failure instead of the library's clear error message.
- **Workaround:** pass `validFrom >= recoveryTime + 1` (this app's `buildCancel` does).
- **Fix:** change the guard to `<=`.

Part A2 checks this boundary for four slot offsets. This is the only disagreement, and the suite reports it as known.

**F5. Settings: a pending pause does not block redemptions (by design; an operational note).**
`redeem` reads only `current`, not `next`. A pause takes effect only after `apply`, which is at least `PROPOSE_TTL_MS` (3 minutes in the template) after the proposal. Teams must plan their incident response around that delay.
Test: `finding_pending_pause_does_not_block_redeem`.

Several attacks on the Settings read were **rejected as they should be** (all tested):
- a fake Settings UTxO under an attacker's policy, alone or listed before the real paused one
- the Settings UTxO placed in `inputs` instead of `reference_inputs`
- a malformed Settings datum
- the right policy with the wrong token name

## eUTxO review checklist

- [ ] **Double satisfaction.** Can one output or one burn satisfy two script inputs? *(F2; vesting: tested, rejected)*
- [ ] **Own-input binding.** Does the spend handler look at *its own* input, or only at facts about the whole transaction? *(F2)*
- [ ] **Continuing output.** Are its address, value **and** datum all checked? Change each one alone. *(vesting: 4 attacks, all rejected)*
- [ ] **Minting.** Check the exact set of tokens under the policy, the sign, the quantity, and the one-shot UTxO. *(gift: 8 attacks, rejected)*
- [ ] **Burn semantics.** Is burning tied to the action it is meant to authorise? *(F1)*
- [ ] **Authorization.** Required signer or withdraw-0 for **this** role. Try the other party and a third party. *(vesting: 3 attacks, rejected)*
- [ ] **Time.** The validator sees only the validity *interval*, in slots. Off-chain guards must use the same rounding and the same strictness (`>` vs `>=`) as on-chain. Test boundaries and millisecond noise. *(F3, F4)*
- [ ] **Reference inputs (oracles, settings).** Identify them by policy **and** token name taken from validator parameters, never from datum or redeemer. Read `reference_inputs`, not `inputs`. Reject malformed datums. *(5 attacks, rejected)*
- [ ] **Governance delays.** What can happen between proposing a change and applying it? *(F5)*
- [ ] **Unhandled purposes.** `else` must fail. *(tested)*
- [ ] **Min-ADA and unprotected value.** Who can take extra ADA in a script output? *(ContractsLibrary documents that the beneficiary can sweep it)*
- [ ] **Mutation score 100%**, or every surviving mutant explained.

## Limits (what this suite does NOT show)

- **The fuzz uses a simulated chain.** It runs on the in-memory SimChain, which evaluates the real validator but does **not** check signatures or fees. "Thief rejected" means the script rejected a transaction that names the thief as required signer. A real node would also require the thief's signature.
- **Vesting coverage is narrow.** It is fuzzed with ADA-only bundles and key credentials. Native-token bundles and script beneficiaries (withdraw-0) are not covered.
- **Double satisfaction coverage is narrow.** It was tested with two plans that have an **identical** datum and one continuing output. Other pairings were not.
- **Mutations are syntactic.** The operators are: drop an `&&` operand, swap a comparison, off-by-one on a literal, `fail`→`True`, drop a `!`, and search an empty list. A 100% score means every one of *these* weakenings is caught, not that the validator is correct.
- **No formal verification.** ContractsLibrary ships Lean 4 proofs for its validators. This suite tests the boundary between off-chain and on-chain code, which those proofs do not cover. That boundary is where F3 and F4 live.
