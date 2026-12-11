// Prepayment policy: `prepay_window` in the lease terms.
//
// `None` keeps the original rule: any installment may be paid at any time.
// `Some(w)` lets installment k be paid only from `due(k) - w` on, judged at the
// validity range's lower bound (a time the ledger guarantees has passed), so a
// payment cannot be back-dated into the window. Paying late is always allowed.
//
// The fixture terms have installment k due at t = 1_000 * k.

use aiken/fuzz
use canon
use canon/fixtures.{
  ada_payment, between, lease, lease_input, lease_output, originate_tx, own_ref,
  pay_tx, policy, seed, settings_name, settings_policy, terms,
}
use canon/types.{LeaseDatum, LeaseTerms, Originate, Pay}
use cardano/transaction.{Transaction, placeholder}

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

fn window(w: Int) -> LeaseTerms {
  LeaseTerms { ..terms(False), prepay_window: Some(w) }
}

/// Pays installment `paid + 1` in a transaction valid from `from`.
fn pay_from(t: LeaseTerms, paid: Int, from: Int) -> Bool {
  let d = lease(t, paid)
  spend(d, Pay, between(pay_tx(d, 100_000_000), from, from + 100))
}

test prepay_none_pays_long_before_the_due_date() {
  pay_from(terms(False), 0, -1_000_000)
}

test prepay_window_pays_at_the_window_start() {
  pay_from(window(300), 0, 700)
}

test prepay_window_rejects_one_ms_before_the_window() fail {
  pay_from(window(300), 0, 699)
}

test prepay_window_second_installment_window() {
  pay_from(window(300), 1, 1_700)
}

test prepay_window_second_installment_too_early() fail {
  pay_from(window(300), 1, 1_699)
}

test prepay_window_allows_paying_late() {
  pay_from(window(300), 0, 50_000)
}

test prepay_zero_window_pays_on_the_due_date() {
  pay_from(window(0), 0, 1_000)
}

test prepay_zero_window_rejects_before_the_due_date() fail {
  pay_from(window(0), 0, 999)
}

// Without a finite lower bound the ledger guarantees no time has passed.
test prepay_window_rejects_an_open_lower_bound() fail {
  let d = lease(window(300), 0)
  spend(d, Pay, pay_tx(d, 100_000_000))
}

test prepay_window_originates() {
  mint(Originate { seed: seed() }, originate_tx(lease(window(0), 0)))
}

test prepay_negative_window_cannot_originate() fail {
  mint(Originate { seed: seed() }, originate_tx(lease(window(-1), 0)))
}

test prop_prepay_accepts_any_time_from_the_window_start(
  (w, delay) via fuzz.both(
    fuzz.int_between(0, 10_000),
    fuzz.int_between(0, 1_000_000),
  ),
) {
  pay_from(window(w), 0, 1_000 - w + delay)
}

test prop_prepay_rejects_any_time_before_the_window(
  (w, early) via fuzz.both(
    fuzz.int_between(0, 10_000),
    fuzz.int_between(1, 1_000_000),
  ),
) fail {
  pay_from(window(w), 0, 1_000 - w - early)
}

// The other side of payment timing: anything that favours a late payer is
// judged at the upper bound, so a wide validity interval cannot make a late
// payment look on time. Default declared at 1_600 with installment 1 unpaid;
// the lessee pays it in a transaction valid from 1_000 (its due date) to five
// days later. Installment 2 (due 2_000) falls inside that interval, so the
// default may not be cleared.
test late_payment_cannot_backdate_via_validity_interval() fail {
  let d = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1, default_declared_at: None }),
    ],
  }
    |> between(1_000, 1_000 + 5 * 86_400_000)
  spend(d, Pay, tx)
}

// The same payment, recorded honestly (the default stays), is accepted.
test late_payment_with_a_wide_interval_keeps_the_default() {
  let d = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1 }),
    ],
  }
    |> between(1_000, 1_000 + 5 * 86_400_000)
  spend(d, Pay, tx)
}
