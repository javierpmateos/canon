// Two lease terms: a late fee and a deadline for the purchase option.
//
// `late_fee`: an installment paid after its grace period also pays the fee,
// indexed like the installment. Lateness is judged at the validity range's
// upper bound, a time the ledger guarantees has not passed yet, so a late
// payer cannot dodge the fee by back-dating the transaction.
//
// `option_window`: once `w` has passed after the last due date, the lessor may
// close a fully paid lease the lessee has neither bought nor returned
// (`Expire`) and keep the deposit. Until the lessor acts, the lessee may still
// buy or return.
//
// The fixture terms: installment k due at t = 1_000 * k, 500 ms grace, three
// installments of 100 ada, so the last one is due at t = 3_000.

use aiken/fuzz
use aiken/interval
use canon
use canon/fixtures.{
  ada_payment, between, burn_state, deposit, key_address, lease, lease_input,
  lease_output, lessor_key, lessor_token_input, originate_tx, own_ref, pay_tx,
  policy, seed, settings_name, settings_observed, settings_policy, terms,
  thief_key, wallet_input,
}
use canon/logic
use canon/types.{
  Expire, LeaseDatum, LeaseTerms, Originate, Pay, Purchase, Return,
}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  NoDatum, Output, OutputReference, Transaction, placeholder,
}

fn spend(d: LeaseDatum, action, tx: Transaction) -> Bool {
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(d),
    action,
    own_ref(),
    tx,
  )
}

fn mint(action, tx: Transaction) -> Bool {
  canon.canon.mint(settings_policy, settings_name, action, policy, tx)
}

// ------------------------------------------------------------------ late fee

/// The fixture terms with a 10 ada late fee.
fn fee_terms() -> LeaseTerms {
  LeaseTerms { ..terms(False), late_fee: 10_000_000 }
}

/// Pays installment 1 (due 1_000, late after 1_500) with `amount`, in a
/// transaction valid from `from` to `until`.
fn pay_first(t: LeaseTerms, amount: Int, from: Int, until: Int) -> Bool {
  let d = lease(t, 0)
  spend(d, Pay, between(pay_tx(d, amount), from, until))
}

test late_fee_not_owed_within_the_grace() {
  pay_first(fee_terms(), 100_000_000, 1_000, 1_500)
}

test late_fee_paid_after_the_grace() {
  pay_first(fee_terms(), 110_000_000, 2_000, 2_100)
}

test late_fee_missing_after_the_grace() fail {
  pay_first(fee_terms(), 100_000_000, 2_000, 2_100)
}

test late_fee_one_lovelace_short() fail {
  pay_first(fee_terms(), 109_999_999, 2_000, 2_100)
}

// The lower bound is inside the grace but the upper one is past it: the ledger
// only guarantees the upper bound has not passed, so the payment may be late.
test late_fee_judged_at_the_upper_bound() fail {
  pay_first(fee_terms(), 100_000_000, 1_400, 1_501)
}

// With a late fee in the terms, a payment needs a finite upper bound.
test late_fee_needs_an_upper_bound() fail {
  let d = lease(fee_terms(), 0)
  spend(d, Pay, pay_tx(d, 110_000_000))
}

test no_late_fee_pays_late_without_one() {
  pay_first(terms(False), 100_000_000, 50_000, 50_100)
}

// Without a fee in the terms, an open-ended payment still works.
test no_late_fee_needs_no_upper_bound() {
  let d = lease(terms(False), 0)
  spend(d, Pay, pay_tx(d, 100_000_000))
}

// Indexed: the index doubled (1_000 → 2_000), so the installment and the fee
// double too: 200 + 20 ada.
test late_fee_is_indexed() {
  let d = lease(LeaseTerms { ..terms(True), late_fee: 10_000_000 }, 0)
  let tx = Transaction {
    ..pay_tx(d, 220_000_000),
    reference_inputs: [settings_observed(2_000, 1_000)],
    validity_range: interval.between(2_000, 2_100),
  }
  spend(d, Pay, tx)
}

test late_fee_indexed_at_the_base_amount() fail {
  let d = lease(LeaseTerms { ..terms(True), late_fee: 10_000_000 }, 0)
  let tx = Transaction {
    ..pay_tx(d, 210_000_000),
    reference_inputs: [settings_observed(2_000, 1_000)],
    validity_range: interval.between(2_000, 2_100),
  }
  spend(d, Pay, tx)
}

// A late payment that cures a declared default carries the fee as well.
test late_fee_owed_by_a_cure() fail {
  let d = LeaseDatum {
    ..lease(fee_terms(), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1, default_declared_at: None }),
    ],
    validity_range: interval.between(1_700, 1_800),
  }
  spend(d, Pay, tx)
}

test late_fee_paid_by_a_cure() {
  let d = LeaseDatum {
    ..lease(fee_terms(), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(110_000_000),
      lease_output(LeaseDatum { ..d, paid: 1, default_declared_at: None }),
    ],
    validity_range: interval.between(1_700, 1_800),
  }
  spend(d, Pay, tx)
}

test late_fee_originates() {
  mint(Originate { seed: seed() }, originate_tx(lease(fee_terms(), 0)))
}

test late_fee_negative_cannot_originate() fail {
  mint(
    Originate { seed: seed() },
    originate_tx(lease(LeaseTerms { ..terms(False), late_fee: -1 }, 0)),
  )
}

/// Any upper bound past the grace owes the fee.
test prop_late_fee_owed_whenever_the_upper_bound_is_late(
  until via fuzz.int_between(1_501, 1_000_000),
) fail {
  pay_first(fee_terms(), 100_000_000, 1_000, until)
}

/// Any window that ends within the grace owes no fee.
test prop_late_fee_not_owed_within_the_grace(
  until via fuzz.int_between(0, 1_500),
) {
  pay_first(fee_terms(), 100_000_000, until - 100, until)
}

// ------------------------------------------------------------------ option deadline

/// The fixture terms with an option window of 1_000 ms: the lessor may close a
/// fully paid lease strictly after t = 3_000 + 1_000.
fn option_terms() -> LeaseTerms {
  LeaseTerms { ..terms(False), option_window: Some(1_000) }
}

/// The lessor closes a fully paid lease, keeping the deposit.
fn expire_tx(from: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(lease(option_terms(), 3)), lessor_token_input()],
    outputs: [
      Output {
        address: key_address(lessor_key),
        value: from_lovelace(deposit)
          |> add(policy, logic.lessor_name(fixtures.id()), 1),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    mint: burn_state(),
    validity_range: interval.between(from, from + 100),
  }
}

fn expire(d: LeaseDatum, tx: Transaction) -> Bool {
  spend(d, Expire, tx)
}

test expire_after_the_option_window() {
  expire(lease(option_terms(), 3), expire_tx(4_001))
}

test expire_at_the_end_of_the_option_window() fail {
  expire(lease(option_terms(), 3), expire_tx(4_000))
}

test expire_without_an_option_window() fail {
  let d = lease(terms(False), 3)
  expire(
    d,
    Transaction {
      ..expire_tx(50_000),
      inputs: [lease_input(d), lessor_token_input()],
    },
  )
}

test expire_with_installments_unpaid() fail {
  let d = lease(option_terms(), 2)
  expire(
    d,
    Transaction {
      ..expire_tx(50_000),
      inputs: [lease_input(d), lessor_token_input()],
    },
  )
}

test expire_by_a_third_party() fail {
  let thief = wallet_input(
    OutputReference {
      transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    thief_key,
    from_lovelace(2_000_000),
  )
  let d = lease(option_terms(), 3)
  expire(d, Transaction { ..expire_tx(4_001), inputs: [lease_input(d), thief] })
}

test expire_without_burning_the_state_token() fail {
  let d = lease(option_terms(), 3)
  expire(
    d,
    Transaction {
      ..expire_tx(4_001),
      mint: assets.zero,
      outputs: [lease_output(d)],
    },
  )
}

// Without a finite lower bound the ledger guarantees no time has passed.
test expire_needs_a_lower_bound() fail {
  let d = lease(option_terms(), 3)
  expire(
    d,
    Transaction { ..expire_tx(4_001), validity_range: interval.everything },
  )
}

// Until the lessor acts, the lessee may still exercise the option or return.
test purchase_after_the_option_window() {
  let d = lease(option_terms(), 3)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [ada_payment(50_000_000)],
    mint: burn_state(),
    extra_signatories: [fixtures.lessee_key],
    validity_range: interval.between(50_000, 50_100),
  }
  spend(d, Purchase, tx)
}

test return_after_the_option_window() {
  let d = lease(option_terms(), 3)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    mint: burn_state(),
    extra_signatories: [fixtures.lessee_key],
  }
  spend(d, Return, tx)
}

test option_window_originates() {
  mint(Originate { seed: seed() }, originate_tx(lease(option_terms(), 0)))
}

test option_window_negative_cannot_originate() fail {
  mint(
    Originate { seed: seed() },
    originate_tx(
      lease(LeaseTerms { ..terms(False), option_window: Some(-1) }, 0),
    ),
  )
}

/// Any time up to the end of the window is too early.
test prop_expire_refused_until_the_window_ends(
  from via fuzz.int_between(-1_000_000, 4_000),
) fail {
  expire(lease(option_terms(), 3), expire_tx(from))
}

/// Any time after it is allowed.
test prop_expire_allowed_after_the_window(
  from via fuzz.int_between(4_001, 1_000_000),
) {
  expire(lease(option_terms(), 3), expire_tx(from))
}

// ------------------------------------------------------------------ currency

// A currency no output can carry makes every installment unpayable: after the
// grace the lessor may declare a default and, after the delay, terminate and
// keep the deposit, the "default a lessee who could not pay" that R1 closed
// for the payout. Ada is the empty policy with the empty name; a native token
// has a 28-byte policy and a name of at most 32 bytes.

/// The fixture terms paid in `policy`/`name`.
fn currency_terms(policy: ByteArray, name: ByteArray) -> LeaseTerms {
  LeaseTerms { ..terms(False), currency_policy: policy, currency_name: name }
}

fn originate_in(policy: ByteArray, name: ByteArray) -> Bool {
  mint(
    Originate { seed: seed() },
    originate_tx(lease(currency_terms(policy, name), 0)),
  )
}

// quantity_of(v, "", "USD") is 0 for every value: nothing can pay it.
test currency_ada_policy_with_a_name_cannot_originate() fail {
  originate_in("", "USD")
}

test currency_short_policy_cannot_originate() fail {
  originate_in(#"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "USD")
}

test currency_name_over_32_bytes_cannot_originate() fail {
  originate_in(
    #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    #"000000000000000000000000000000000000000000000000000000000000000000",
  )
}

// The consequence, on today's validator: such a lease is past its grace and
// the lessor may declare a default, while no payment of it can succeed.
test currency_unpayable_lease_cannot_be_paid() fail {
  let d = lease(currency_terms("", "USD"), 0)
  spend(d, Pay, between(pay_tx(d, 100_000_000), 1_000, 1_100))
}

// Controls: ada, and a native token with a 28-byte policy and a 32-byte name.
test currency_ada_originates() {
  originate_in("", "")
}

test currency_native_token_originates() {
  originate_in(
    #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    #"0000000000000000000000000000000000000000000000000000000000000000",
  )
}
