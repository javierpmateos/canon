# Canon: financial leases on Cardano

Canon puts a financial lease on chain: a lessee uses an asset (a tractor, a
truck, a machine) and pays a fixed schedule of installments. At the end the
lessee may buy the asset for a residual price or return it. Installments may
be fixed or **indexed** to a published index (an inflation unit such as UVA,
a CPI, an accumulated rate), so the lessor keeps its real value.

The model follows the financial-lease semantics of ERC-8348 (an Ethereum
standard draft by the same author), adapted to eUTxO. The code here is new.

Source: `on-chain/validators/canon.ak`, `on-chain/lib/canon/{types,logic}.ak`.
Off-chain: `off-chain/src/canon.ts`, `off-chain/src/canon-settings.ts`.

## Actors

| Actor | How they are identified | What they can do |
|---|---|---|
| Lessee | `lessee` credential in the datum (key or script) | Originate (signs the terms), purchase or return at the end |
| Lessor | Whoever holds the lease's **lessor token** | Declare default, terminate, redirect payments |
| Anyone | – | Pay the next installment |
| Protocol admin | The Settings instance's admin key | Publish the index; pause new originations |

The lessor position is a native token, so it can be sold or pledged like any
other asset (for example to a fund that buys lease receivables). The lessee
position is a credential and does not move.

## Assets

One validator, `canon(settings_policy, settings_name)`, is both the minting
policy and the spending validator, so the **policy id equals the script hash**
of the lease address.

Per lease, with `id = blake2b_224(seed_tx_id ++ seed_output_index as 2 bytes)`
and `seed` a UTxO spent at origination (so `id` is unique):

| Token | Asset name | Where it lives |
|---|---|---|
| Lessor token | `0x00 ++ id` | Free: the lessor's wallet, a fund, a vault |
| State token | `0x01 ++ id` | Always inside the lease UTxO, until the lease closes |

The **lease UTxO** sits at the script address and holds the lessee's security
deposit plus the state token. A UTxO at the address without a state token is
not a lease and the validator refuses to spend it.

## Protocol settings (contracts-library)

Protocol-wide values are published through a typed **Settings** instance from
IOG's contracts-library (propose, then apply after a delay). Leases read it as
a reference input and check its policy and token name, so a forged Settings
UTxO is ignored.

```
CanonSettings { config: CanonConfig {
  originations_paused: Bool,        -- blocks new leases only, never payments
  index: Int,                       -- the published index (> 0 to be usable)
  index_observed_at: Int,           -- when that value was observed (ms)
  index_previous_observed_at: Int,  -- when the previous value was observed
} }
```

Pausing never blocks payments, purchases or returns: a pause must not push a
lessee into arrears.

## Datum

```
LeaseDatum {
  lease_id, lessee: Credential, payout: Address,
  terms: LeaseTerms { currency_policy, currency_name, installment, installments,
                      first_due, period, grace, purchase_price, indexed,
                      index_tolerance, termination_delay,
                      prepay_window: Option<Int>, late_fee,
                      option_window: Option<Int> },
  legal: LegalRef { agreement_hash, jurisdiction, asset_reference },
  origin_index, paid, default_declared_at: Option<Int>,
}
```

Installment `k` (1-based) is due at `first_due + (k - 1) × period`. Indexed
amounts are `ceil(amount × index_now / origin_index)`: rounding always favours
the party being paid. `legal` binds the on-chain lease to the signed paper
contract (its hash), the jurisdiction and the asset (for example a VIN).

## Rules

Times come from the transaction's validity range: **now** is its lower bound
(a time that has passed) and **deadline** its upper bound (a time that has not
passed yet). Each rule uses the bound that cannot be abused.

**Originate** (mint, `Originate { seed }`): Settings not paused and index > 0;
`seed` is spent; exactly one lessor token and one state token are minted, with
the names derived from `seed`; the state token goes to a fresh lease UTxO at
the script address (no reference script) whose datum has `lease_id = id`,
`paid = 0`, no default, `origin_index = index`; the terms are sane
(installment, installments, period > 0, grace, price ≥ 0, termination delay
> 0, tolerance ≥ 2 if indexed, prepayment window ≥ 0 if set, late fee ≥ 0,
option window ≥ 0 if set, a payable currency: ada (empty policy and name) or a
28-byte policy with a name of at most 32 bytes); the payout is payable; the lease output holds
its state token and no other Canon token (no lessor token, its own or another
lease's); the lessee signs. **Two parties:** the payout is a key address
whose key signs too and receives the lessor token, so whoever collects holds
the lessor position and agreed to it.

Every spend of a lease checks that the spent UTxO carries its state token.
"Lessor" below means the lease's lessor token is in an input that is not at
the Canon script (a lease UTxO, spendable by anyone through `Pay`, never
lends its contents any authority).
When the lease continues, there is exactly one output with the state token, at
the **same address** (stake part included), with the **same value** and the
expected datum.

| Redeemer | Who | Rule |
|---|---|---|
| `Pay` | anyone | At any time when `prepay_window` is `None` (installments may be paid ahead, one at a time, at the index of the day). With `Some(w)`, **now** ≥ due date of installment `paid + 1` − `w`; overdue installments are always payable. Pays installment `paid + 1` (indexed if needed), plus the (indexed) `late_fee` when the **deadline** is past that installment's due date + grace, to `payout`, tagged with the spent lease's output reference as inline datum. Datum: `paid + 1`. If a default was declared and nothing else is overdue at the **deadline**, the default is cleared (cure). |
| `Purchase` | lessee | All installments paid; pays the (indexed) purchase price to `payout`, tagged; burns the state token. The lessee takes the deposit. |
| `Return` | lessee | All installments paid; burns the state token. |
| `DeclareDefault` | lessor | No default yet; **now** > due date of the first unpaid installment + grace; index liveness (below). Records `default_declared_at = deadline`, so it cannot be back-dated. |
| `Terminate` | lessor | Default declared; **now** > `default_declared_at + termination_delay`; index liveness; burns the state token. The lessor keeps the deposit. |
| `SetPayout` | lessor | Changes `payout` only. |
| `Expire` | lessor | `option_window` is `Some(w)`; all installments paid; **now** > due date of the last installment + `w`; burns the state token. The lessor keeps the deposit. Until then (and until the lessor acts) the lessee may still `Purchase` or `Return`. No index rule applies, while an indexed `Purchase` needs a usable index (SECURITY.md, J1). |

Burning lessor tokens (`Burn`) is always allowed: every quantity under the
policy must be negative.

**Tagged payments.** A payment counts only if its output carries the spent
lease's output reference as inline datum. Two leases spent in one transaction
cannot share one payment (double satisfaction).

## Payment-path liveness

A lessor must not be able to default a lessee who could not pay. For indexed
leases the amount due depends on the index, so default actions (declare,
terminate) require, with `G = index_tolerance / 2`:

- **Rule A.** The index is usable (> 0) and fresh at the **deadline**:
  `deadline − index_observed_at ≤ index_tolerance`. Judging at the deadline
  stops a transaction opened while the index was fresh from being used after
  it went stale.
- **Rule B.** The index has been continuously fresh during `[now − G, now]`:
  either the current observation is older than `now − G`, or the previous one
  is and the gap between them was within the tolerance. Otherwise (an outage,
  or no history yet) the lessor waits `G` after the index comes back, so the
  lessee has time to pay.

A zero or negative index also closes `Pay` for indexed leases (it would make
installments free).

These are the rules ERC-8348 adopted for payment-path liveness (ethereum/ERCs
PR #2140), here enforced on chain from the Settings' last two observations.

## Invariants

1. A lease UTxO always holds exactly one state token; minting it requires a
   unique seed, and it leaves the script only by burning.
2. `paid` only increases, by one per `Pay`, and never exceeds `installments`.
3. The deposit never leaves the lease while it is open.
4. Every counted installment was paid to `payout`, in the lease currency, at
   least the indexed amount, and is tied to that lease (tag).
5. No default action succeeds while the lessee may have been unable to pay:
   before the grace period, while the index is stale or unusable, or within
   `G` after it recovers.
6. A declared default is cured by paying everything due, and termination needs
   a delay greater than zero after the declaration.

## Trust and limits

- The Settings admin publishes the index and its observation times; lessees
  trust it as they trust the rate itself. A wrong index harms one side.
  Replacing the admin is the contracts-library's concern.
- While the index is unusable, an indexed lease cannot be purchased, but it
  can still be returned, and closed with `Expire` once the option window has
  passed (SECURITY.md, J1).
- A continuing lease keeps its exact value while its datum may grow (a
  declared default, `paid` past 23, a longer payout), so the lease value must
  stay above the ledger minimum for the largest datum (SECURITY.md, J2).
- Settings keep only two observations. A history the rule cannot see counts
  as not fresh (fail-closed): after launch, indexed leases cannot be defaulted
  until `G` has passed, unless the launch attests an earlier observation.
- Not implemented: early payoff (settling the rest at a
  discount), mutual termination, partial payments. Release of the physical asset is off chain (the legal contract).
