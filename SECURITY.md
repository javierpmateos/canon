# Security

How Canon was tested, what that found, and what it does not show. The method
is my own audit framework, written for EVM bug bounties and adapted to eUTxO.
The suite itself (`security/mutate.py`, the fuzzer, this checklist) predates
the hackathon. It is declared in the README.

| Phase | Here | Where |
|---|---|---|
| Targeted scenarios | Every `attack_*` test starts from a transaction the validator accepts and changes **one** thing. It must be rejected. | `on-chain/validators/canon_security.test.ak` |
| Boundaries | Accepted cases at the exact edge of each time and amount rule | `on-chain/validators/canon.test.ak` |
| Properties | Invariants checked on generated cases (aiken-lang/fuzz): every amount, index and window, not just the chosen ones | `on-chain/validators/canon_properties.test.ak` |
| Differential | Random lifecycles against the compiled validator; an independent model predicts each verdict and the resulting lease | `app/security/canon-lifecycle-fuzz.ts` |
| Verification | Mutation testing: weaken each check in turn and expect a test to fail. | `security/mutate.py` |
| Prepayment window | Each edge of the window, its interaction with paying late, and a late payment trying to look on time through a wide interval | `on-chain/validators/canon_prepay.test.ak` |
| Independent review | A separate AI agent that had not written the code reviewed the validator, proving each finding with a test | `on-chain/validators/canon_review.test.ak` |
| Secondary market | The same phases for `market.ak`: attacks, properties, composition with Canon in one transaction, an independent review by an AI agent (not an external audit), mutation testing and a differential fuzzer | `on-chain/validators/market*.test.ak`, `app/security/market-fuzz.ts` |
| Integration | The full lifecycle on a Yaci devnet with two parties, the market on the devnet (list, buy with `SetPayout`, the next installment to the buyer, cancel), and in the browser against the compiled validators | `off-chain/src/canon.integration.test.ts`, `off-chain/src/market.integration.test.ts` |

```bash
just test-on-chain     # 347 Aiken tests (310 unit, 37 property-based); the summary
                        # reports 4010 checks: each property counts its 100 cases
just security-fuzz-canon  # lifecycle fuzz against the compiled validator (about 1 min)
just security-mutate   # mutation testing of canon.ak and logic.ak (about 40 min)
just test              # everything, including the devnet
```

## Canon results

Versions: cardano-init 0.6.1 `--contracts-library`, Aiken 1.1.24, stdlib 4.0.0, contracts-library-aiken 0.1.0, Mesh 2.0.1.

| Check | Result |
|---|---|
| Canon tests | 34 behaviour and boundary + 78 security (77 attacks) + 22 from the two reviews + 2 for R6 + 6 for R7 + 13 for the prepayment window + 25 for the late fee and the purchase-option deadline + 9 with two leases in one transaction + 25 property-based, all pass (214) |
| Lifecycle fuzz (seed 20261211, 40 runs; seed 7, 120 runs) | Random leases now carry a late fee and a purchase-option deadline, and the lessor tries to close them (Expire) at the edge of the rule. Seed 7: 243 tampered payments, 10 payments before their prepayment window and 115 late installments paid without their fee, all rejected; 23 closings accepted and 283 refused, each as the model predicted |
| Mutation testing, `canon.ak` + `logic.ak` | 204 mutants: 143 killed, 57 do not compile, **4 survive, all equivalent** (below). Full table in [`security/mutation-report.md`](security/mutation-report.md). Run before R6 and the new terms. The checks added since were weakened by hand, one at a time (11 mutants: the fee skipped, judged at the lower bound or unindexed; each condition of `Expire` dropped or loosened; the two new term checks at origination dropped): every one is caught. Dropping the R7 currency check makes its three attack tests fail |
| Devnet lifecycle (Yaci) | Passes: default → cure → completion → purchase; a lease with a prepayment window: payment → default → termination; a lease with a late fee and a purchase-option deadline: a late payment with its fee → the lessor closes it |
| Browser end-to-end (demo mode) | Passes, no console errors |

## What the process found in Canon

Each of these was found by the tests or the review during the hackathon and
is fixed. Every fix has a test that fails without it.

**R1. A payout no payment could reach (found by the independent review).** The
lessor token holder could `SetPayout` to an address that no ledger output can
carry, such as a 1-byte key hash. Every `Pay` then failed, and after the grace
the lessor could declare a default and terminate, keeping the deposit: exactly
the "default a lessee who could not pay" that the liveness rules exist to
prevent. `SetPayout` and `Originate` now require a payable address (28-byte
payment and stake hashes, no pointer).
Tests: `review_set_payout_short_key_hash`, `_short_script_hash`,
`_short_stake_hash`, `_pointer_stake`, `review_originate_with_unpayable_payout`,
`review_unpayable_payout_cannot_be_reached_by_default`, and three controls that
real addresses (key + stake key, script + script stake, script payout) still pass.

**R2. The lessor token locked inside the lease (independent review).** An
origination could put the lessor token in the lease UTxO itself. Since the
lessor check looks for the token among the spent inputs, anyone spending the
lease would then act as the lessor. `Originate` now requires the lease output
to hold no lessor token.
Test: `review_originate_with_lessor_token_inside_lease`.

**R3. Recovery after a zero index (independent review).** Rule B sees
observation times, not values, so an outage caused by publishing index 0 (which
closes indexed payments) left no gap behind it. The off-chain publisher now
treats a fix after an unusable index as a fresh history, so defaults wait the
full recovery grace (`withIndex`, unit-tested). On chain this remains an
operating rule of the Settings administrator (see *Accepted by design*).

**R4. Five checks no test guarded (independent review).** The reviewer weakened
each one by hand and the whole suite still passed: the cure on the last
installment, the state-token check on the spent input (a look-alike UTxO riding
on a genuine burn), the lessor token as a reference input, the seed as a
reference input, and the tag on the purchase payment. Each now has a test.
Tests: `review_last_installment_cures_late`, `review_fake_lease_rides_on_a_real_burn`,
`review_lessor_token_as_reference_input`, `review_seed_as_reference_input`,
`review_purchase_paid_with_another_leases_tag`.

**R5. The lessee alone chose where the lessor token went (second review).**
Origination is built and signed by the lessee. It could name the lessor's
address as payout, so the payments looked right, while keeping the lessor
token, and later redirect the payments with `SetPayout`. Origination is now
two-party: the payout must be a key address, that key must sign, and the
lessor token must go to that same key. Whoever collects holds the lessor
position and agreed to it. A lessee may still be its own lessor (one key, one
signature), and a lessor behind a script receives the position afterwards.
Tests: `two_party_without_the_lessors_signature`,
`two_party_lessee_keeps_the_lessor_token`, `two_party_lessor_token_to_a_third_key`,
`two_party_originate_paying_a_script`, and the accepted cases
`two_party_lessor_signs_and_holds_the_token`,
`two_party_lessor_token_to_the_same_key_other_stake`,
`two_party_lessee_is_its_own_lessor`. The first four fail without the rule;
`two_party_lessor_paid_but_token_kept` (an output reaches the lessor's key,
but the token goes elsewhere) was added when mutation testing showed that
part of the rule unguarded.

**R6. Another lease's lessor token locked inside a lease (third review, a follow-up to R2).**
The R2 fix only refused a lease's *own* lessor token in its UTxO. An
origination could still lock the lessor token of a different lease X inside a
new lease Y. Lease Y is spendable by anyone through `Pay`, and the lessor check
accepted the token in any input, so whoever paid an installment of Y could, in
the same transaction, act as X's lessor: redirect X's payout to itself, declare
default or terminate. It needs the holder of lessor token X to put it there, so
it is a trap for a careless or tricked holder rather than a direct theft, but
the effect is total loss of X's lessor position. Two fixes, each guarded by its
own test: `Originate` now requires the lease output to carry exactly its state
token and no other Canon token, and a lessor token held in an input at the
Canon script no longer counts as the lessor's presence. Tests:
`attack_originate_with_another_leases_lessor_token`,
`attack_lessor_token_inside_a_lease_authorises_nobody` (both accepted, i.e.
the attack worked, before the fix). The same reasoning applies to any script
UTxO that anyone can spend (see *Accepted by design*).

**R7. A currency no output can carry (fourth review).** `Originate` checked
every term except the currency. A lease could be created in a pair no ledger
value can hold: the empty policy with a non-empty name (`quantity_of` is then
always 0), a policy that is not 28 bytes, or a name longer than 32 bytes.
Every `Pay` then fails, and after the grace the lessor may declare a default
and terminate, keeping the deposit: the same "default a lessee who could not
pay" as R1, through the terms instead of the payout. It needs the lessee's
signature, but a wallet shows the datum as opaque bytes. `Originate` now
requires ada (empty policy and name) or a 28-byte policy with a name of at
most 32 bytes. Tests: `currency_ada_policy_with_a_name_cannot_originate`,
`currency_short_policy_cannot_originate`,
`currency_name_over_32_bytes_cannot_originate` (all three accepted before the
fix), `currency_unpayable_lease_cannot_be_paid`, and two controls (ada, and a
native token with a 32-byte name).

**C1. Liveness rule A could be bypassed with a wide validity window.** Freshness
of the index was judged at the window's lower bound. A lessor could build a
default transaction whose window opened while the index was fresh and land it
after the index went stale. Now rule A uses the upper bound.
Test: `attack_declare_with_a_window_opened_while_fresh`.

**C2. A zero index made indexed installments free.** With `index = 0` in
Settings (an operator mistake), `ceil(amount × 0 / origin)` is 0, so any
output satisfied the payment. Now `Pay` fails while the index is not positive,
and so do default actions.
Tests: `attack_pay_indexed_with_a_zero_index`, `attack_declare_with_a_zero_index`.

**C3. Recovery race.** With rule A alone, the transaction right after an index
outage could declare a default, before a lessee who could not pay had time to
pay. Settings now keep the previous observation time, and default actions wait
a recovery grace (rule B). This is the issue raised in the ERC-8348 review and
fixed there in PR #2140.
Tests: `attack_declare_during_the_recovery_grace`,
`attack_declare_right_after_a_gap_above_tolerance`,
`attack_terminate_during_the_recovery_grace`, plus the accepted boundaries.

**C4. Termination for default ignored the index.** It is a default action too.
It now applies rules A and B.
Tests: `attack_terminate_while_index_stale`, `terminate_indexed_lease_with_fresh_index`.

**C5. Off-chain: a valid cure was built as "still in default".** The cure rule
judges "everything due" at the upper bound. With a 5-minute window, a payment
that caught up shortly before the next due date was built without clearing the
default. The browser end-to-end run showed it. The builder now closes the
window before the next due date when that makes the payment a cure.

**C6. Off-chain: default actions offered up to one slot too early.** The
script requires `now > due + grace`, where `now` is the window's lower bound,
which starts on a whole-second slot. The app enabled the button at
`due + grace + 1 ms`, so a click in that first second built a transaction the
script rejected. The browser end-to-end run caught it. Times shown to the
user are now rounded to the first slot the script accepts, and the builder
checks the edge before building.

**C7. Ambiguous lease id.** An early derivation hashed a CBOR encoding of the
seed. It now hashes plain bytes (`tx_id ++ index as 2 bytes`), with one known
vector checked in Aiken, TypeScript and Python.

**C8. Gaps found by mutation testing.** Missing boundary tests for every
origination term, the origination index, the cure rule, the token names, a
reference script on the lease output, burning on `Return`, and the exact edges
of the liveness rules (index 1, previous observation at the start of the
grace, a gap equal to the tolerance, a history one millisecond too short).
Each one now has a test, and the mutant it let through is now killed.

**Surviving mutants (equivalent).**
- `canon.ak` Originate, `state == state_name(id)` → `True`. The lease output is
  found by the state token `0x01 ++ id`. If the minted state token had another
  name, no output would hold that token and the transaction fails anyway.
- `canon.ak` Originate, `quantity_of(out.value, policy_id, lessor) == 0` →
  `True` (the R2 check). Since two-party origination (R5), the one lessor
  token minted must sit at the signing lessor's key address, never at the
  script, so this check is now redundant. It stays as a second line.
- `canon.ak` Burn, `quantity < 0` → `<= 0` and `< 1`. The ledger never puts a
  zero quantity in a transaction's mint field, so these accept the same
  transactions.

**Off-chain and MCP review (not counted among the five validator reviews: the first, R1–R4; the second, R5; the third, R6; the fourth, R7; and the market's, M1–M7).** A separate AI agent read the
repository at the prepayment-window version. Checked against the code:
- *Fixed:* the MCP labelled every amount as ada, but a lease may be paid in a
  native token. Amounts now carry their unit, and `canon_yield` refuses
  token-paid leases. The contractual IRR (app and MCP) now warns when
  installments are overdue, since it counts them as collected today, and says
  it assumes the option is exercised at the last due date. The publisher now
  also refuses an index observation older than the one already published (it
  only checked the new pair against itself). The hosted MCP caches chain
  reads, rate-limits each client, caps request size and binds to localhost
  unless told otherwise. Each fix has a test (`mcp/test.ts`).
- *Added after it:* the hosted server's `/chain` relay, so the GitHub Pages
  app can use a browser wallet on preprod. It relays only the reads the app
  makes and the submission of transactions the visitor signed in their own
  wallet; it cannot sign or move funds, and the worst abuse is spending the
  provider's free preprod quota, which the per-client and total limits bound.
- *Not a flaw:* a third party could build `Return` or `Purchase` with its own
  wallet as the payer and receive the deposit as change, but only with the
  lessee's signature over that transaction body, outputs included: the lessee
  sees and approves where the deposit goes. The validator leaves routing to
  the signer (see below).
- *Roadmap:* valuing the residual asset and the arrears risk, an atomic
  assignment of the lessor token with its payout, CIP-113 transfer rules, an
  on-chain cap on the number of installments, and stablecoin payments in the
  app (the validator already accepts any currency).

**Fourth review (late fee, `Expire`, the lessor-position sale).** A reviewer
audited the late fee, the purchase-option deadline and the atomic sale. Each
finding below has a test that fails without the fix:
- *Fixed on chain:* R7 above.
- *Fixed off chain, the seller signed blind.* `buyLessorPosition` is built by
  the buyer, and the seller's signature covers everything the transaction
  names, not only the token's UTxO. A dishonest buyer could have spent other
  UTxOs of the seller's, used one as collateral (lost if the buyer makes a
  script fail), added a withdrawal of the seller's rewards, or paid less than
  agreed. `checkLessorSale` is the seller's check before co-signing: exactly
  one of the seller's UTxOs spent (the token's), none as collateral, no
  certificates, withdrawals or governance actions, and at least the rest of
  that UTxO plus the price paid to the seller. Five tests in `canon.test.ts`.
- *Fixed off chain, a fee charged to an on-time payer.* In the last minute of
  the grace, `pay()` kept a 5-minute window whose upper bound fell past the
  grace, so it added the late fee while the app showed the plain amount. The
  window now ends at the grace's end whenever at least a second is left (if
  it expires before the transaction lands, the payment is late for real).
  Test: *an on-time payment in the last minute of the grace owes no fee*.
- *Checked, no finding:* a late last installment without its fee, a zero
  grace at the exact boundary, a prepayment window with an upper bound past
  the grace, indexed rounding at 1001/1000; `Expire` early, by a third party,
  with installments unpaid or in default, or doubled with another lease.

## Canon Market (secondary market for lessor positions)

`on-chain/validators/market.ak` (spec: [`spec/market.md`](spec/market.md)) is a
separate validator: Canon was not changed or redeployed for it. It is the one
kind of script R6 warns about, a place where a lessor token sits in an input
that third parties can spend, so it was built to be spendable only by a buyer
who pays the full price or by the seller.

| Check | Result |
|---|---|
| Market tests | 103, all pass: 14 behaviour, 28 attacks (`market_security`), 12 composition tests that run **both** validators on the same transaction (`market_canon`), 12 property-based, and the independent review's 37 (`market_audit`) |
| Independent review (AI agent, not an external audit) | A separate agent that had not seen the code or its tests tried to break it: M1–M7 below. The test engineer, working in parallel, found M1 and M3 on its own |
| Mutation testing, `market.ak` + `market/logic.ak` | 66 mutants: 38 compile, **all 38 killed** (two first survived and got a test each). [`security/mutation-report-market.md`](security/mutation-report-market.md) |
| Real validators, off-chain | `off-chain/src/market.offline.test.ts` builds list, buy (with `SetPayout`) and cancel with the off-chain code and evaluates both compiled validators in Mesh's local evaluator: the honest paths pass, an underpaid seller, a missing fee, an untagged payment, a hidden lease, one payment for two listings and a stranger's cancel are refused |
| Differential fuzz (`app/security/market-fuzz.ts`, 380 runs over 7 seeds) | Several leases, six actors (lessee, lessor, three investors, a thief), random listings, re-listings, buys (with `SetPayout` or by reference, two at once), cancels, lessee payments and closings in between, against the compiled market and Canon validators. An independent model predicts every verdict. **No disagreement.** 2,992 tampered transactions (seller or fee short by one, untagged or mis-tagged payments, one output for two listings, a buy combined with Purchase/Return/Terminate/Expire, an extra Canon token, a Canon-token price, a stranger's cancel, a thief's `SetPayout` through a listing), all rejected by the market validator itself. After every step: token conservation, each lease's payout is its last buyer, the treasury holds exactly the fees, sellers get price − fee plus their locked ada, value conserved. It found one off-chain bug (a 100% fee on a token price built a zero-quantity output), fixed |

**What the review found (all with tests; M1–M5 fixed before deployment).**

- **M1 (low).** With `pay_to` equal to the treasury, one output carrying
  `price − fee` passed both payment checks, so the fee was skipped. Now such a
  listing must receive the whole price in one output.
- **M2 (low).** A lease closed in the same transaction (its state token burned)
  still counted as live, so an intermediary relying on the check (a buy order)
  could be made to pay for a position that ends at once. A Buy now refuses any
  burn of the lease's state token.
- **M3 (low).** A listing could hold a second lessor token, sold (and its
  authority handed over) at the first one's price, a trap like R6. A listing
  must now hold exactly one Canon token, its own lessor token.
- **M4 (low).** A price in the very lessor token being sold let the buyer pay
  the seller with it. Prices under the Canon policy are refused.
- **M5 (informational).** `fee_bps` outside [0, 10000] would pay the seller
  nothing. The validator now refuses to trade under such a deployment.
- **M6 (accepted).** The fee rounds down, to 0 for tiny prices in a coarse unit;
  a seller could also trade off-market. The fee is a service charge, not a
  control.
- **M7 (accepted, spec corrected).** A listing with a stake credential is
  buyable; the spec now says only the off-chain code omits it.

**Accepted by design.** A UTxO sent to the market without a datum is locked
for good (nobody can prove they are its seller): only the off-chain code
creates listings. Where the buyer sends the token is the buyer's business. In
the Buy transaction the buyer already acts as the new lessor (that is how the
payout moves atomically); `market_canon` shows Canon alone would accept any
spent listing as the lessor's presence, so the market is the guard, and
every way to spend a listing either pays the seller or is signed by them. The ada locked in a listing (the ledger
minimum next to the lessor token) and anything else the seller put in it go
back to the seller in the purchase the off-chain code builds, but the script
does not require it: a buyer building its own transaction could keep them.
The off-chain code lists the token with the minimum ada and nothing else, so
the most a seller can lose this way is that minimum (about 1.5 ada).

**Found by the devnet test.** `list`, `buy` and `cancel` built their
transactions from a snapshot of the wallet instead of the wallet itself, so a
caller that signs with the building wallet (the CLI) had nothing to sign with.
The offline tests submit unsigned transactions to the emulator and missed it.
They now pass the wallet, as `CanonContract` does, and an offline test signs a
listing the way the CLI does (it fails without the fix). The same devnet run then
found two more: a buy valid for 10 minutes reached past the devnet's time
horizon, so the node could not translate its upper bound into a time (now 3
minutes, inside any network's horizon); and the test still expected the
seller to receive only the net price, before the locked ada was returned.

## Pre-submission check (an AI agent, at `bc85fe9`)

A last check before submission, by an AI agent and after the five reviews
above (not an external audit), read `canon.ak`, `market.ak` and their libraries and
tried to break them: double satisfaction across leases and listings, extra
Canon tokens, datum and payout hijacking, minting and burning, validity
intervals, Settings spoofing, treasury addresses with a stake part, buying a
closed position, fee rounding. No theft or lock by an unprivileged party was
found. The claimed fixes were checked by undoing each one in a scratch copy
and running the suite: M1, M2, M3, R5, R6 (the Canon-script exclusion in the
lessor check) and R7 each make their own tests fail. The committed
`plutus.json` matches the sources, and applying the deployment parameters
gives the deployed Canon policy (`3d87d97c…575b`) and market script
(`c08ba25b…08cb`). Three edges and one deployment note are documented:

- **J1. An index outage can cost the lessee the purchase option (design).**
  On an indexed lease, `Purchase` reads the index and fails while it is
  unusable (zero or negative, or a Settings datum that does not decode).
  `Expire` reads no Settings, so the lessor can still close the lease once the
  option window has passed. `Return` needs no index, so the deposit is never
  trapped, but the right to buy the asset can be lost. A stale index does not
  block `Purchase` (the last value is used), only an unusable one. This needs
  a Settings fault (a trusted party) during the last part of the window. The
  rule is not enforced on chain: the Settings operator must never publish an
  unusable index (as for R3), lessees of indexed leases with an option window
  should buy before the window ends, and an honest lessor's tools should not
  offer `Expire` on an indexed lease while the index is unusable or within the
  recovery grace after it. A later version could apply the liveness rules to
  `Expire` on indexed leases.
- **J2. The lease value must cover the largest datum it can reach (minor).**
  A continuing lease output must carry exactly the input's value, so nobody
  can add lovelace, but its datum grows. For the 219-byte test datum: 10
  bytes when a default is declared, 1 byte when `paid` reaches 24 (1 more at
  256), and 39 bytes when `SetPayout` moves from an enterprise to a base
  address. The ledger's minimum (`coinsPerUTxOByte` per byte, 4310 lovelace
  today) grows with it, so a lease originated with exactly the minimum for
  its first datum could not take those steps: the lessor could never declare
  a default, and the 24th installment could not be paid. Deposits well above
  the minimum (the app's default is 50 ada) are not affected. Originations
  should keep a margin of at least 0.5 ada over the minimum of the first
  datum.
- **J3. A currency under the Canon policy (accepted, like R7).** `Originate`
  accepts a lease priced in a Canon token, for instance a lessor token, of
  which one exists: at most one installment can ever be paid, and the lessor
  may then default the lease. Any token without circulating supply has the
  same effect and cannot be refused on chain; both parties sign the terms
  (R5), so wallets and the app should show the currency in plain words.
- **J4. The preprod Settings apply changes without a delay (documentation).**
  `deployments/preprod.json` launches Settings with `applyDelay: 0`, so an
  index or pause change takes effect as soon as its proposal's validity window
  ends: the propose/apply step gives lessees no notice period on preprod. The
  checklist's "Governance delays" holds only with a non-zero `applyDelay`,
  which a mainnet launch should set.

## Accepted by design

- **Installment and late fee round up separately.** An indexed lease may
  collect at most one unit more than the exact total, always to the lessor.
- **The late fee is judged at the upper bound as an inclusive time.** The
  ledger's upper bound is exclusive, so the fee may apply one millisecond
  early; with one-second slots this has no practical effect.
- **After the option window, `Return`/`Purchase` and `Expire` compete.**
  Whichever lands first wins. The lessor token stays in the lessor's wallet
  after `Expire` and may be burned.
- **`buyLessorPosition` refuses fully paid leases.** Such a position still has
  value (the purchase price, or the deposit through `Expire`), but selling it
  is left to a later version.

- **The Settings admin is trusted for the index and its observation times**, as
  an oracle is. Lessees and lessors both depend on it.
- **Burning a lessor token is always allowed.** It gives up the lessor
  position (no one can then declare default or redirect payments). The lease
  still runs and closes normally.
- **The lessor token is authority wherever it sits.** Holding it in an input
  is what makes a transaction the lessor's. Outside Canon (R6), a lessor token
  placed in a script UTxO that third parties can spend (a DEX order, a vault,
  a lending pool) lets whoever spends that UTxO act as the lessor in the same
  transaction. Integrations should keep it in a key wallet or in a script that
  only its owner can spend.
- **The late fee needs a finite upper bound.** With a fee in the terms, a
  payment without one fails, because lateness is judged there. The off-chain
  builder always sets one, ending it at the grace's end when that is near, so
  an on-time payer is never charged for a wide window.
- **The purchase option lapses only when the lessor acts.** After the
  deadline the lessee may still buy or return until the lessor closes the
  lease; the first transaction to spend the lease wins.
- **Pausing originations never blocks payments.**
- **Fail-closed history.** With only two observations kept, a newly launched
  Settings blocks defaults on indexed leases for one grace period.
- **A fix after a zero index must restart the history** (R3). The bundled
  publisher does it; a custom one must set the previous observation time to
  the new one.
- **The lessor can spend the lease to change the payout at any time**, which
  invalidates a payment built against the old lease UTxO; the payer rebuilds
  it. Repeating this to stall a cure only costs fees, so it is an operational
  risk for a hostile lessor rather than a theft. Not prevented on chain.
- **Both parties sign the origination (R5), and the terms are theirs.** The
  validator fixes the token names, the state token's place, a payable payout
  held by the signing lessor and sane terms. The amounts (installment,
  deposit, currency, purchase price) are what the two parties signed. The
  physical asset is delivered off chain, after the lessor sees the lease on
  chain.
- **Each closing pays the deposit to the one party that can sign it.**
  `Purchase` and `Return` need the lessee's signature and the deposit is the
  lessee's; `Terminate` needs the lessor's and the deposit is the lessor's.
  The validator does not choose the signer's change address: the owner of the
  value routes it. The lease value cannot change while the lease is open.
- **Installments may be paid ahead, one at a time, at the index of the day
  they are paid**, with no discount (there is no early payoff). Indexed
  installments are amounts in index units, so paying one early delivers the
  same real value sooner: it does not shift inflation onto the lessor.
- **Whether installments may be paid ahead is the originator's choice**
  (`prepay_window`). With a window, installment k is payable only from
  `due(k) - window`, judged at the validity range's lower bound, so a payment
  cannot be back-dated into the window. The window is only a floor: overdue
  installments are always payable, and paying late is never blocked, so a
  window of zero cannot trap a lessee in arrears. Anything that favours a late
  payer (the cure) is judged at the upper bound, so a wide validity interval
  cannot make a late payment look on time
  (`late_payment_cannot_backdate_via_validity_interval`). Where the lessee is a
  consumer, local law may grant a right to prepay: such leases should be
  originated without a window.
- **While the index is late, payments and the purchase price use the last
  published value** (fail-safe). Defaults wait; whichever side the stale value
  favours, the gap is bounded by the lease's tolerance.
- **Leases are permissionless to originate, so their size is the originator's
  choice.** The off-chain code never loops over a lease's installments (the
  overdue count is a formula) and the app draws at most 36 of them.
- **The off-chain publisher refuses index observations from the future or
  older than the previous one** (`CanonSettings.propose`). The validator itself
  trusts the admin's times.

## Limits

- Not implemented: early payoff, partial payments, mutual termination.
- Mutation operators are syntactic. A full score means each of *these*
  weakenings is caught, not that the validator is correct.
- The lifecycle fuzz checks itself by breaking its own model: it catches a
  model off by one second at the grace, termination delay and rule A edges,
  and a wrong recovery grace or cure rule. It misses an exact-millisecond
  equality at rule B, which the Aiken boundary tests cover. Like the vesting
  fuzz, it runs on the SimChain: no signature or fee checks.
- No formal verification of Canon. The Settings validator from
  contracts-library ships Lean proofs. Canon only reads it.
- `npm audit` (production dependencies, 13 Dec 2026) reports high and
  moderate advisories in `undici` and `@fastify/busboy`, pulled in through
  `@meshsdk/core` → `@meshsdk/provider` → `@utxorpc/sdk`. Canon's code
  (off-chain, MCP, app) imports none of them: it uses a Blockfrost-compatible
  provider, and the MCP server reads JSON bodies with Node's `http`, not
  multipart. The suggested fix downgrades Mesh to 1.7.9, which would break
  the build, and the off-chain package has none. Before mainnet: move to a
  Mesh release with a patched `undici`, or pin one through `overrides`, and
  rerun the whole suite.

## eUTxO review checklist (applied to Canon)

- [x] **Double satisfaction.** One payment cannot count for two leases: each payment carries the spent lease's output reference. *(`attack_double_satisfaction_one_payment_two_leases`, `attack_pay_untagged`)*
- [x] **Own-input binding.** The spend handler finds its own input and requires its state token. *(`attack_fake_lease_without_state_token`)*
- [x] **Continuing output.** Address (stake part included), value and datum are checked, each one changed alone. *(`attack_pay_changes_*`, `attack_pay_takes_deposit`, `attack_pay_changes_lease_stake_key`)*
- [x] **Minting.** Exact token set, names derived from the seed, quantities, seed spent. *(23 `attack_originate_*`)*
- [x] **Burn semantics.** Closing a lease must burn its state token, or the token could leave the script. *(`attack_purchase_without_burning_state`, `attack_return_without_burning_state`, `attack_terminate_without_burning_state`)*
- [x] **Addresses taken from redeemers or datums.** Checked to be payable on the ledger. *(R1, `review_set_payout_*`)*
- [x] **Authorization.** Lessee by credential (key or withdraw-0 script), lessor by token. Each role tried by the other party and by a third party. *(`*_by_third_party`, `attack_set_payout_with_forged_lessor_token`)*
- [x] **Time.** Each rule uses the bound that cannot be abused: lower for "after" (including the prepayment window), upper for "fresh until", for the cure and for recording the default. *(C1, `attack_declare_backdated`, `attack_cure_without_upper_bound`, `prepay_window_rejects_an_open_lower_bound`, `late_payment_cannot_backdate_via_validity_interval`)*
- [x] **Reference inputs.** Settings identified by policy **and** name from validator parameters, read from `reference_inputs` only. *(`attack_*_fake_settings`, `attack_pay_indexed_settings_as_spent_input`)*
- [x] **Governance delays.** Index changes go through propose/apply. Pausing only blocks new leases.
- [x] **Unhandled purposes.** `else` fails. *(`attack_other_purpose`)*
- [x] **Reference scripts on script outputs.** Rejected on the lease output. *(`attack_originate_with_reference_script`, `attack_pay_attaches_reference_script`)*
- [x] **Mutation score 100%**, or every surviving mutant explained (below).

## Versions

`contracts-library-aiken` v0.1.0 and `@contracts-library/meshjs` 0.2.0 are the
pair the `cardano-init` scaffold pinned in the first commit, although the
library publishes each npm release with the Aiken library of the same version.
Canon reads the Settings datum through the Aiken library and the deployed
Settings comes from the npm package: the devnet test and the preprod
deployment read the same datum, so this pair works today. Aligning both on one
release, then rebuilding and redeploying, is a step before mainnet.

The six earlier preprod deployments of Canon (policies `12eb92f7…beec`,
`ed2feaca…99e0`, `0fa85c25…4f24`, `c960ae7a…140b`, `7d8d8334…38e0` and
`2baaf7c8…7749`, listed in `deployments/preprod.json`) are superseded by the
current validator; their demo leases stay there and are not migrated.

## Template validators (pre-existing work)

Before the hackathon I ran the same suite on the cardano-init template's gift
card and on contracts-library vesting (commit `f8de938`). These findings are
about those components, not Canon. The gift card is the template's example: it
is built and tested with the project but not deployed, and Canon does not use it.

Versions: cardano-init 0.6.1 `--contracts-library`, Aiken 1.1.24, contracts-library-aiken 0.1.0, `@contracts-library/meshjs` 0.2.0, Mesh 2.0.1. December 2026.

| Check | Result |
|---|---|
| Gift card + Settings attack scenarios | 23 security tests plus the template's 7: **30/30 pass** |
| Mutation score, `giftcard.ak` | **100%** (28/28 mutants killed), including dropping `!settings.pause_protocol` |
| Vesting attacks (11 tampered transactions) | All rejected **by the script**. An untampered control transaction built with the same code is accepted. |
| Vesting invariants I1–I5 | Held for every seed tried (20261210, 1, 2), with claim times that include millisecond noise |
| Differential, claims (A1) | 40/40 accepted on-chain. Against 0.1.0 the same test scored **0/40** (T-F3). |
| Differential, cancel boundary (A2) | **One disagreement** (T-F4) |

**T-F1. Gift card: burning does not require redeeming (design; permanent loss).**
The `gift_card` policy accepts `Burn` in a transaction that does not spend the gift UTxO. Burning does not read the Settings, so it is accepted even while the protocol is paused. The policy is one-shot, so the token can never be minted again, and `redeem` requires burning it. If the token is burned some other way (a wallet's "burn" button, a script), the gift stays locked forever.
Tests: `finding_burn_without_redeem_is_accepted`, `finding_burn_accepted_while_protocol_paused`.
*Fix idea:* have the Burn branch also require an input from the redeem address.

**T-F2. Gift card: one burn unlocks every UTxO at the redeem address (design + off-chain; permanent loss).**
`redeem` ignores its datum and its own input. A single burn satisfies it for every UTxO at that address, such as a top-up or a second payment by mistake. A redeem transaction that spends only one of them is also accepted, and after the burn the others can never be spent. The template's `redeemGiftCard` spends exactly one UTxO.
Test: `finding_one_burn_unlocks_every_utxo_at_the_address`.

**T-F3. ContractsLibrary 0.1.0: `buildClaimTx` built partial claims the validator rejected (off-chain; liveness). Fixed in 0.2.0.**
The builder rounded the validity bound *down* to the start of the slot, but it computed the remainder using the exact time in milliseconds. The validator uses the slot start, so it required a slightly larger remainder than the builder left. The differential test found this without prior knowledge: 0/40 claims were accepted, short by between a few thousand lovelace and about 3 ADA. In 0.2.0, `claimParts` rounds `validFrom` *up* to a slot start. Part A1 is now the regression test for that fix: 40/40 accepted.

**T-F4. ContractsLibrary 0.2.0: `cancelParts` accepts `validFrom == recoveryTime`, which the validator rejects (off-chain; off-by-one).**
The off-chain guard is `if (validFrom < recoveryTime) throw`, while the validator requires `validFrom > recoveryTime`. The library's README also says "must be > recoveryTime".
- **When it happens:** when `recoveryTime` falls exactly on a slot start. On preprod and mainnet slots are 1 s, so this is any `recoveryTime` that is a whole second. In that case the transaction is valid from exactly `recoveryTime`, and the script rejects it.
- **What it looks like:** the library builds a cancel the chain will not accept, and the user sees a script failure instead of the library's clear error message.
- **Workaround:** pass `validFrom >= recoveryTime + 1` (this app's `buildCancel` does).
- **T-Fix:** change the guard to `<=`.

Part A2 checks this boundary for four slot offsets. This is the only disagreement, and the suite reports it as known.

**T-F5. Settings: a pending pause does not block redemptions (by design; an operational note).**
`redeem` reads only `current`, not `next`. A pause takes effect only after `apply`, which is at least `PROPOSE_TTL_MS` (3 minutes in the template) after the proposal. Teams must plan their incident response around that delay.
Test: `finding_pending_pause_does_not_block_redeem`.

Several attacks on the Settings read were **rejected as they should be** (all tested):
- a fake Settings UTxO under an attacker's policy, alone or listed before the real paused one
- the Settings UTxO placed in `inputs` instead of `reference_inputs`
- a malformed Settings datum
- the right policy with the wrong token name

### Limits of the template run

- **The fuzz uses a simulated chain.** It runs on the in-memory SimChain, which evaluates the real validator but does **not** check signatures or fees. "Thief rejected" means the script rejected a transaction that names the thief as required signer. A real node would also require the thief's signature.
- **Vesting coverage is narrow.** It is fuzzed with ADA-only bundles and key credentials. Native-token bundles and script beneficiaries (withdraw-0) are not covered.
- **Double satisfaction coverage is narrow.** It was tested with two plans that have an **identical** datum and one continuing output. Other pairings were not.
- **Mutations are syntactic.** The operators are: drop an `&&` operand, swap a comparison, off-by-one on a literal, `fail`→`True`, drop a `!`, and search an empty list. A 100% score means every one of *these* weakenings is caught, not that the validator is correct.
- **No formal verification.** ContractsLibrary ships Lean 4 proofs for its validators. This suite tests the boundary between off-chain and on-chain code, which those proofs do not cover. That boundary is where F3 and F4 live.
