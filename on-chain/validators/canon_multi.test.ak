// Two leases in one transaction.
//
// Every lease is its own UTxO, so a transaction may spend several. Each spend
// is validated on its own, against its own lease, and must not be satisfied by
// what belongs to the other: a payment counts only for the lease its tag names,
// a lessor token authorises only its own lease, and each lease continues with
// its own state token and datum. Lease A is the fixtures' lease at `own_ref`;
// lease B has its own seed and sits at `other_ref`.

use aiken/fuzz
use aiken/interval
use canon
use canon/fixtures.{
  ada_payment, burn_state, deposit, key_address, lease, lease_input,
  lease_output, lessee_key, lessor_key, lessor_token_input, other_ref, own_ref,
  payment, policy, settings_name, settings_policy, terms, wallet_input,
}
use canon/logic
use canon/types.{
  DeclareDefault, LeaseAction, LeaseDatum, Pay, SetPayout, Terminate,
}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}

fn seed_b() -> OutputReference {
  OutputReference {
    transaction_id: #"ab10000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn id_b() -> ByteArray {
  logic.lease_id(seed_b())
}

fn lease_b(paid: Int) -> LeaseDatum {
  LeaseDatum { ..lease(terms(False), paid), lease_id: id_b() }
}

fn output_b(d: LeaseDatum) -> Output {
  let raw: Data = d
  Output {
    address: fixtures.script_address(),
    value: from_lovelace(deposit) |> add(policy, logic.state_name(id_b()), 1),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn input_b(d: LeaseDatum) -> Input {
  Input { output_reference: other_ref(), output: output_b(d) }
}

fn lessor_token_b() -> Input {
  wallet_input(
    OutputReference {
      transaction_id: #"cc10000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    lessor_key,
    from_lovelace(2_000_000) |> add(policy, logic.lessor_name(id_b()), 1),
  )
}

fn spend_a(d: LeaseDatum, action: LeaseAction, tx: Transaction) -> Bool {
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(d),
    action,
    own_ref(),
    tx,
  )
}

fn spend_b(d: LeaseDatum, action: LeaseAction, tx: Transaction) -> Bool {
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(d),
    action,
    other_ref(),
    tx,
  )
}

/// A 100 ada payment to the lessor tagged for lease B.
fn payment_b() -> Output {
  payment(key_address(lessor_key), from_lovelace(100_000_000), other_ref())
}

/// Pays installment 1 of both leases, each with its own tagged payment.
fn pay_both() -> Transaction {
  let a = lease(terms(False), 0)
  let b = lease_b(0)
  Transaction {
    ..placeholder,
    inputs: [lease_input(a), input_b(b)],
    outputs: [
      ada_payment(100_000_000),
      payment_b(),
      lease_output(LeaseDatum { ..a, paid: 1 }),
      output_b(LeaseDatum { ..b, paid: 1 }),
    ],
  }
}

test multi_pay_two_leases_in_one_transaction() {
  let tx = pay_both()
  and {
    spend_a(lease(terms(False), 0), Pay, tx),
    spend_b(lease_b(0), Pay, tx),
  }
}

// One payment, tagged for A, cannot also pay B.
test multi_one_payment_cannot_pay_both() fail {
  let a = lease(terms(False), 0)
  let b = lease_b(0)
  let tx = Transaction {
    ..pay_both(),
    outputs: [
      ada_payment(200_000_000),
      lease_output(LeaseDatum { ..a, paid: 1 }),
      output_b(LeaseDatum { ..b, paid: 1 }),
    ],
  }
  spend_b(b, Pay, tx)
}

// The datums swapped between the two continuing outputs: each state token now
// sits under the other lease's datum.
test multi_swapped_datums_are_refused() fail {
  let a = lease(terms(False), 0)
  let b = lease_b(0)
  let raw_b: Data = LeaseDatum { ..b, paid: 1 }
  let raw_a: Data = LeaseDatum { ..a, paid: 1 }
  let tx = Transaction {
    ..pay_both(),
    outputs: [
      ada_payment(100_000_000),
      payment_b(),
      Output { ..lease_output(a), datum: InlineDatum(raw_b) },
      Output { ..output_b(b), datum: InlineDatum(raw_a) },
    ],
  }
  spend_a(a, Pay, tx)
}

// The deposits swapped: lease B's output carries lease A's deposit plus its
// own, lease A's output is left with only its state token.
test multi_deposit_moved_to_the_other_lease() fail {
  let a = lease(terms(False), 0)
  let b = lease_b(0)
  let tx = Transaction {
    ..pay_both(),
    outputs: [
      ada_payment(100_000_000),
      payment_b(),
      Output {
        ..lease_output(LeaseDatum { ..a, paid: 1 }),
        value: from_lovelace(2_000_000)
          |> add(policy, logic.state_name(fixtures.id()), 1),
      },
      Output {
        ..output_b(LeaseDatum { ..b, paid: 1 }),
        value: from_lovelace(deposit * 2 - 2_000_000)
          |> add(policy, logic.state_name(id_b()), 1),
      },
    ],
  }
  spend_a(a, Pay, tx)
}

// The lessor of A declares a default on A (in arrears) while B is paid.
test multi_declare_default_on_one_and_pay_the_other() {
  let a = lease(terms(False), 0)
  let b = lease_b(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a), input_b(b), lessor_token_input()],
    outputs: [
      payment_b(),
      lease_output(LeaseDatum { ..a, default_declared_at: Some(1_600) }),
      output_b(LeaseDatum { ..b, paid: 1 }),
    ],
    validity_range: interval.between(1_501, 1_600),
  }
  and {
    spend_a(a, DeclareDefault, tx),
    spend_b(b, Pay, tx),
  }
}

// A's lessor token does not authorise anything on B.
test multi_lessor_token_of_one_lease_cannot_redirect_the_other() fail {
  let b = lease_b(1)
  let new_payout = key_address(lessee_key)
  let tx = Transaction {
    ..placeholder,
    inputs: [input_b(b), lessor_token_input()],
    outputs: [output_b(LeaseDatum { ..b, payout: new_payout })],
  }
  spend_b(b, SetPayout { payout: new_payout }, tx)
}

test multi_each_lessor_token_redirects_its_own_lease() {
  let a = lease(terms(False), 1)
  let b = lease_b(1)
  let new_payout = key_address(lessee_key)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a), input_b(b), lessor_token_input(), lessor_token_b()],
    outputs: [
      lease_output(LeaseDatum { ..a, payout: new_payout }),
      output_b(LeaseDatum { ..b, payout: new_payout }),
    ],
  }
  and {
    spend_a(a, SetPayout { payout: new_payout }, tx),
    spend_b(b, SetPayout { payout: new_payout }, tx),
  }
}

// Terminating A burns A's state token only; B is paid and continues.
test multi_terminate_one_and_pay_the_other() {
  let a = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let b = lease_b(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a), input_b(b), lessor_token_input()],
    outputs: [payment_b(), output_b(LeaseDatum { ..b, paid: 1 })],
    mint: burn_state(),
    validity_range: interval.between(3_601, 3_700),
  }
  and {
    spend_a(a, Terminate, tx),
    spend_b(b, Pay, tx),
  }
}

// Burning A's state token does not let B close: B still needs its own burn.
test multi_burning_one_state_token_does_not_close_the_other() fail {
  let a = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let b = LeaseDatum { ..lease_b(0), default_declared_at: Some(1_600) }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a), input_b(b), lessor_token_input(), lessor_token_b()],
    mint: burn_state(),
    validity_range: interval.between(3_601, 3_700),
  }
  spend_b(b, Terminate, tx)
}

/// Terminate: refused at any time up to the end of the delay (declared at
/// 1_600, delay 2_000), allowed at any time after it.
fn terminate_at(from: Int) -> Bool {
  let a = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a), lessor_token_input()],
    mint: burn_state(),
    validity_range: interval.between(from, from + 100),
  }
  spend_a(a, Terminate, tx)
}

test prop_terminate_refused_until_the_delay_ends(
  from via fuzz.int_between(-1_000_000, 3_600),
) fail {
  terminate_at(from)
}

test prop_terminate_allowed_after_the_delay(
  from via fuzz.int_between(3_601, 1_000_000),
) {
  terminate_at(from)
}

/// Cure: paying installment 1 of a defaulted lease clears the default only if
/// the transaction ends before installment 2 falls due (t = 2_000).
fn cure_until(until: Int) -> Bool {
  let a = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(a)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..a, paid: 1, default_declared_at: None }),
    ],
    validity_range: interval.between(until - 100, until),
  }
  spend_a(a, Pay, tx)
}

test prop_cure_accepted_before_the_next_due_date(
  until via fuzz.int_between(1_700, 2_000),
) {
  cure_until(until)
}

test prop_cure_refused_once_the_next_installment_may_be_due(
  until via fuzz.int_between(2_001, 1_000_000),
) fail {
  cure_until(until)
}
