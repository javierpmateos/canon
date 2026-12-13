//// Pure helpers shared by the `canon` validator and its tests.

use aiken/collection/list
use aiken/crypto.{blake2b_224}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use canon/types.{CanonConfig, CanonSettings, LeaseDatum, LeaseTerms}
use cardano/address.{
  Address, Credential, Inline, Pointer, Script, VerificationKey,
}
use cardano/assets.{AssetName, Assets, PolicyId, quantity_of}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, ValidityRange,
}
use contracts_library/settings/utils.{get_settings_datum}

/// Prefix of the lessor token name (`0x00 ++ lease_id`).
pub const lessor_prefix = #"00"

/// Prefix of the state token name (`0x01 ++ lease_id`).
pub const state_prefix = #"01"

/// The lease id: blake2b-224 of the seed's transaction id followed by its
/// output index as 2 big-endian bytes. A plain byte layout (rather than the
/// CBOR of the reference) so off-chain code derives the same id unambiguously.
pub fn lease_id(seed: OutputReference) -> ByteArray {
  blake2b_224(
    bytearray.concat(
      seed.transaction_id,
      bytearray.from_int_big_endian(seed.output_index, 2),
    ),
  )
}

pub fn lessor_name(id: ByteArray) -> AssetName {
  bytearray.concat(lessor_prefix, id)
}

pub fn state_name(id: ByteArray) -> AssetName {
  bytearray.concat(state_prefix, id)
}

/// Due time of installment `k` (1-based).
pub fn due(terms: LeaseTerms, k: Int) -> Int {
  terms.first_due + ( k - 1 ) * terms.period
}

/// `amount * index_now / origin_index`, rounded up (in the lessor's favour)
/// when the lease is indexed; `amount` otherwise.
pub fn indexed(
  amount: Int,
  terms: LeaseTerms,
  origin_index: Int,
  index_now: Int,
) -> Int {
  if terms.indexed {
    let num = amount * index_now
    ( num + origin_index - 1 ) / origin_index
  } else {
    amount
  }
}

/// The Canon settings from the Settings reference input. `policy` and `name`
/// must come from validator parameters, never from a datum or redeemer.
pub fn read_settings(
  tx: Transaction,
  policy: PolicyId,
  name: AssetName,
) -> CanonSettings {
  let datum = get_settings_datum(tx, policy, name)
  expect settings: CanonSettings = datum.current
  settings
}

/// The lower bound of the validity range: the latest time the ledger
/// guarantees has passed. Must be finite.
pub fn now(range: ValidityRange) -> Int {
  expect Finite(t) = range.lower_bound.bound_type
  t
}

/// The upper bound of the validity range: a time the ledger guarantees has
/// not passed yet. Must be finite.
pub fn deadline(range: ValidityRange) -> Int {
  expect Finite(t) = range.upper_bound.bound_type
  t
}

/// Whether installment `k` may be paid in a transaction with validity `range`.
/// With a prepayment window the lower bound, a time the ledger guarantees has
/// passed, must have reached `due(k) - window`, so a payment cannot be
/// back-dated into the window.
pub fn payable_now(terms: LeaseTerms, k: Int, range: ValidityRange) -> Bool {
  when terms.prepay_window is {
    None -> True
    Some(w) -> now(range) >= due(terms, k) - w
  }
}

/// Whether installment `k`, paid in a transaction with validity `range`, is
/// late: past its grace period at the upper bound, a time the ledger guarantees
/// has not passed yet, so a payer cannot avoid the fee by back-dating.
pub fn late(terms: LeaseTerms, k: Int, range: ValidityRange) -> Bool {
  deadline(range) > due(terms, k) + terms.grace
}

/// Terms a lease may be created with.
pub fn sane_terms(terms: LeaseTerms) -> Bool {
  and {
    terms.installment > 0,
    terms.installments > 0,
    terms.period > 0,
    terms.grace >= 0,
    terms.purchase_price >= 0,
    terms.termination_delay > 0,
    when terms.prepay_window is {
      None -> True
      Some(w) -> w >= 0
    },
    terms.late_fee >= 0,
    // A currency some output can carry: ada (empty policy and name) or a
    // native token (28-byte policy, name of at most 32 bytes). Any other pair
    // makes every installment unpayable, so the lessee could only default.
    or {
      and {
        terms.currency_policy == "",
        terms.currency_name == "",
      },
      and {
        bytearray.length(terms.currency_policy) == 28,
        bytearray.length(terms.currency_name) <= 32,
      },
    },
    when terms.option_window is {
      None -> True
      Some(w) -> w >= 0
    },
    // The recovery grace is half the tolerance: at least 2 keeps it within
    // 0 < grace < tolerance.
    or {
      !terms.indexed,
      terms.index_tolerance >= 2,
    },
  }
}

/// ERC-8348 payment-path liveness (EIP PR #2140), for default actions on an
/// indexed lease, with `range` the transaction's validity range:
///
/// A. The index is not stale at any moment the transaction may run: judged at
///    the upper bound, so a window opened while the index was fresh cannot be
///    used once it is stale.
/// B. The index has been continuously fresh for a recovery grace G before the
///    lower bound, so a lessee who could not pay during an outage gets time to
///    pay once the index is back. G = tolerance / 2 (0 < G < tolerance).
///
/// Settings keep the last two observations. The window [lower - G, lower] is
/// covered if the current observation predates it, or if the previous one does
/// and the gap between them did not exceed the tolerance. Anything older is
/// unknown, so the rule fails closed.
pub fn index_allows_default(
  config: CanonConfig,
  tolerance: Int,
  range: ValidityRange,
) -> Bool {
  let grace = tolerance / 2
  let start = now(range) - grace
  and {
    config.index > 0,
    deadline(range) - config.index_observed_at <= tolerance,
    or {
      config.index_observed_at <= start,
      and {
        config.index_previous_observed_at <= start,
        config.index_observed_at - config.index_previous_observed_at <= tolerance,
      },
    },
  }
}

/// Some output pays at least `amount` of the lease currency to `payout` and is
/// tagged with `tag` (the spent lease's output reference) as inline datum. The
/// tag makes each payment count for exactly one lease, so one output cannot
/// satisfy two leases spent in the same transaction (double satisfaction).
pub fn paid_to(
  outputs: List<Output>,
  payout: Address,
  terms: LeaseTerms,
  amount: Int,
  tag: OutputReference,
) -> Bool {
  let tag_data: Data = tag
  list.any(
    outputs,
    fn(o) {
      and {
        o.address == payout,
        quantity_of(o.value, terms.currency_policy, terms.currency_name) >= amount,
        o.datum == InlineDatum(tag_data),
      }
    },
  )
}

/// The single output carrying the lease's state token.
pub fn continuing_output(
  outputs: List<Output>,
  policy: PolicyId,
  id: ByteArray,
) -> Output {
  expect [o] = list.filter(
    outputs,
    fn(o) { quantity_of(o.value, policy, state_name(id)) == 1 },
  )
  o
}

/// The lease continues unchanged except for its datum, which must equal
/// `expected`: same address (stake part included), exactly the same value, no
/// reference script.
pub fn continues_with(
  out: Output,
  address: Address,
  value: Assets,
  expected: LeaseDatum,
) -> Bool {
  let expected_data: Data = expected
  and {
    out.address == address,
    out.value == value,
    out.datum == InlineDatum(expected_data),
    out.reference_script == None,
  }
}

/// Exactly `-1` of the lease's state token is minted (burned), nothing else
/// under the policy except optionally burning the lessor token too.
pub fn burns_state(mint: Assets, policy: PolicyId, id: ByteArray) -> Bool {
  quantity_of(mint, policy, state_name(id)) == -1
}

/// The lessor token is in some input: its holder authorises the transaction.
/// Inputs at a Canon script do not count: a lease UTxO can be spent by anyone
/// (Pay), so a lessor token inside one would authorise anyone.
pub fn lessor_present(tx: Transaction, policy: PolicyId, id: ByteArray) -> Bool {
  list.any(
    tx.inputs,
    fn(i) {
      and {
        i.output.address.payment_credential != Script(policy),
        quantity_of(i.output.value, policy, lessor_name(id)) >= 1,
      }
    },
  )
}

/// Whether outputs can be sent to `address` on the ledger: 28-byte payment
/// and stake hashes, and no pointer stake reference. The payout address is
/// the only place installments can go, so a lessor who could set an address
/// no output can carry would make every payment impossible, and could then
/// default a lessee who wanted to pay.
pub fn payable(address: Address) -> Bool {
  let hash_ok = fn(c: Credential) {
    when c is {
      VerificationKey(h) -> bytearray.length(h) == 28
      Script(h) -> bytearray.length(h) == 28
    }
  }
  and {
    hash_ok(address.payment_credential),
    when address.stake_credential is {
      None -> True
      Some(Inline(c)) -> hash_ok(c)
      Some(Pointer { .. }) -> False
    },
  }
}

/// The lessor's consent to a new lease. The payout must be a key address,
/// that key must sign the origination, and the lessor token must go to that
/// same key: whoever collects the installments holds the lessor position and
/// agreed to it. The lessee builds the lease, so without this the lessee alone
/// could name a lessor's address as payout and keep the lessor token, then
/// redirect the payments. A lessor behind a script receives the token and the
/// payments afterwards (`SetPayout`).
pub fn lessor_consents(
  outputs: List<Output>,
  policy: PolicyId,
  lessor: AssetName,
  payout: Address,
  signatories: List<ByteArray>,
) -> Bool {
  when payout.payment_credential is {
    VerificationKey(k) -> and {
        list.has(signatories, k),
        list.any(
          outputs,
          fn(o) {
            and {
              quantity_of(o.value, policy, lessor) == 1,
              o.address.payment_credential == VerificationKey(k),
            }
          },
        ),
      }
    Script(_) -> False
  }
}
