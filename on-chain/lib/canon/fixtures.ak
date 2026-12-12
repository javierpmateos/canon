//// Test fixtures for the `canon` validator. Not used by validators, so it does
//// not end up in any compiled script.

use aiken/interval
use canon/logic
use canon/types.{CanonConfig, CanonSettings, LeaseDatum, LeaseTerms, LegalRef}
use cardano/address.{Address, VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types

pub const policy = #"cafe0000000000000000000000000000000000000000000000000001"

pub const settings_policy =
  #"5e771265000000000000000000000000000000000000000000000002"

pub const settings_name = "settings"

pub const attacker_policy =
  #"badbad00000000000000000000000000000000000000000000000003"

pub const lessee_key =
  #"1e55ee00000000000000000000000000000000000000000000000004"

pub const lessor_key =
  #"1e550000000000000000000000000000000000000000000000000005"

pub const thief_key =
  #"741ef000000000000000000000000000000000000000000000000006"

pub const usd_policy =
  #"05d00000000000000000000000000000000000000000000000000007"

pub const usd_name = "USD"

pub const deposit = 40_000_000

pub fn seed() -> OutputReference {
  OutputReference {
    transaction_id: #"aa00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

pub fn id() -> ByteArray {
  logic.lease_id(seed())
}

/// Where the lease UTxO sits in the spending tests.
pub fn own_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"bb00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

pub fn other_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"bb00000000000000000000000000000000000000000000000000000000000000",
    output_index: 1,
  }
}

pub fn script_address() -> Address {
  address.from_script(policy)
}

pub fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

/// 3 monthly-style installments of 100 ada, due at t = 1_000, 2_000, 3_000,
/// 500 ms grace, purchase option at 50 ada.
pub fn terms(indexed: Bool) -> LeaseTerms {
  LeaseTerms {
    currency_policy: "",
    currency_name: "",
    installment: 100_000_000,
    installments: 3,
    first_due: 1_000,
    period: 1_000,
    grace: 500,
    purchase_price: 50_000_000,
    indexed,
    index_tolerance: 10_000,
    termination_delay: 2_000,
    prepay_window: None,
    late_fee: 0,
    option_window: None,
  }
}

pub fn usd_terms() -> LeaseTerms {
  LeaseTerms {
    ..terms(False),
    currency_policy: usd_policy,
    currency_name: usd_name,
    installment: 250_000_000,
  }
}

pub fn lease(t: LeaseTerms, paid: Int) -> LeaseDatum {
  LeaseDatum {
    lease_id: id(),
    lessee: VerificationKey(lessee_key),
    payout: key_address(lessor_key),
    terms: t,
    legal: LegalRef {
      agreement_hash: #"a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9",
      jurisdiction: "AR",
      asset_reference: "tractor-serial-0001",
    },
    origin_index: 1_000,
    paid,
    default_declared_at: None,
  }
}

pub fn lease_value() -> Assets {
  from_lovelace(deposit) |> add(policy, logic.state_name(id()), 1)
}

pub fn lease_output(d: LeaseDatum) -> Output {
  let raw: Data = d
  Output {
    address: script_address(),
    value: lease_value(),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

pub fn lease_input(d: LeaseDatum) -> Input {
  Input { output_reference: own_ref(), output: lease_output(d) }
}

pub fn wallet_input(
  ref: OutputReference,
  key: ByteArray,
  value: Assets,
) -> Input {
  Input {
    output_reference: ref,
    output: Output {
      address: key_address(key),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// An input holding the lessor token (its holder is spending it).
pub fn lessor_token_input() -> Input {
  wallet_input(
    OutputReference {
      transaction_id: #"cc00000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    lessor_key,
    from_lovelace(2_000_000) |> add(policy, logic.lessor_name(id()), 1),
  )
}

/// A payment output to `to`, tagged with `tag`.
pub fn payment(to: Address, value: Assets, tag: OutputReference) -> Output {
  let raw: Data = tag
  Output { address: to, value, datum: InlineDatum(raw), reference_script: None }
}

pub fn ada_payment(amount: Int) -> Output {
  payment(key_address(lessor_key), from_lovelace(amount), own_ref())
}

pub fn settings_input(paused: Bool, index: Int) -> Input {
  settings_input_under(settings_policy, paused, index, 0)
}

/// Settings whose index was observed at `observed_at`, after a regular update
/// 5_000 ms earlier (well within the fixture's 10_000 ms tolerance).
pub fn settings_observed(index: Int, observed_at: Int) -> Input {
  settings_input_under(settings_policy, False, index, observed_at)
}

/// Settings with an explicit previous observation time.
pub fn settings_history(index: Int, previous: Int, observed_at: Int) -> Input {
  settings_with(settings_policy, False, index, previous, observed_at)
}

pub fn settings_input_under(
  p: ByteArray,
  paused: Bool,
  index: Int,
  observed_at: Int,
) -> Input {
  settings_with(p, paused, index, observed_at - 5_000, observed_at)
}

pub fn settings_with(
  p: ByteArray,
  paused: Bool,
  index: Int,
  previous: Int,
  observed_at: Int,
) -> Input {
  let current: Data = CanonSettings {
    config: CanonConfig {
      originations_paused: paused,
      index,
      index_observed_at: observed_at,
      index_previous_observed_at: previous,
    },
  }
  Input {
    output_reference: OutputReference {
      transaction_id: #"dd00000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    output: Output {
      address: address.from_script(p),
      value: from_lovelace(2_000_000) |> add(p, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

/// The transaction that pays installment `paid + 1` of a fixed ADA lease.
pub fn pay_tx(d: LeaseDatum, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(amount),
      lease_output(LeaseDatum { ..d, paid: d.paid + 1 }),
    ],
  }
}

/// Valid from `from` to `until` (both inclusive).
pub fn between(tx: Transaction, from: Int, until: Int) -> Transaction {
  Transaction { ..tx, validity_range: interval.between(from, until) }
}

pub fn burn_state() -> Assets {
  from_asset(policy, logic.state_name(id()), -1)
}

/// A valid origination: spends the seed, mints both tokens, locks the state
/// token with the deposit at the script, signed by the lessee.
pub fn originate_tx(d: LeaseDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(seed(), lessee_key, from_lovelace(500_000_000))],
    reference_inputs: [settings_input(False, 1_000)],
    outputs: [
      lease_output(d),
      Output {
        address: key_address(lessor_key),
        value: from_lovelace(2_000_000)
          |> add(policy, logic.lessor_name(id()), 1),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    mint: from_asset(policy, logic.lessor_name(id()), 1)
      |> add(policy, logic.state_name(id()), 1),
    extra_signatories: [lessee_key, lessor_key],
  }
}
