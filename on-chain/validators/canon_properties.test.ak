//// Property-based tests: each one runs on 100 generated cases (more with
//// `aiken check --max-success`), and a failing case is shrunk to the smallest
//// counterexample. Unit tests pin exact edges; these check the rules hold
//// everywhere in between.
////
//// Logic properties state invariants of the pure functions in canon/logic.
//// Validator properties run the full `canon` validator: accepted ones must
//// pass for every generated case, `fail` ones must be rejected for every case.

use aiken/fuzz
use aiken/interval
use canon
use canon/fixtures.{
  ada_payment, between, lease, lease_input, lease_output, lessor_token_input,
  own_ref, pay_tx, settings_name, settings_observed, settings_policy, terms,
}
use canon/logic
use canon/types.{CanonConfig, DeclareDefault, LeaseDatum, LeaseTerms, Pay}
use cardano/transaction.{OutputReference, Transaction, placeholder}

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

// ---------------------------------------------------------------- logic

// Indexation is the exact ceiling of amount × now / origin: never below the
// proportional amount (the payee is never short-changed) and less than one
// unit above it.
test prop_indexed_amount_is_the_exact_ceiling(
  (amount, origin, now) via fuzz.tuple3(
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
  ),
) {
  let x = logic.indexed(amount, terms(True), origin, now)
  and {
    x * origin >= amount * now,
    ( x - 1 ) * origin < amount * now,
  }
}

// A fixed lease ignores the index entirely.
test prop_fixed_amount_ignores_the_index(
  (amount, origin, now) via fuzz.tuple3(
    fuzz.int_between(1, 1_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000),
    fuzz.int_between(0, 1_000_000_000),
  ),
) {
  logic.indexed(amount, terms(False), origin, now) == amount
}

// Installments are due exactly one period apart, starting at first_due.
test prop_due_dates_step_by_one_period(
  (first, period, k) via fuzz.tuple3(
    fuzz.int_between(0, 2_000_000_000_000),
    fuzz.int_between(1, 31_536_000_000),
    fuzz.int_between(1, 600),
  ),
) {
  let t = LeaseTerms { ..terms(False), first_due: first, period }
  and {
    logic.due(t, 1) == first,
    logic.due(t, k + 1) - logic.due(t, k) == period,
  }
}

// Two seeds that differ only in the output index never give the same lease id.
test prop_lease_ids_differ_by_output_index(
  (i, j) via fuzz.both(fuzz.int_between(0, 65_535), fuzz.int_between(0, 65_535)),
) {
  let tx = #"aa00000000000000000000000000000000000000000000000000000000000000"
  i == j || logic.lease_id(OutputReference(tx, i)) != logic.lease_id(
    OutputReference(tx, j),
  )
}

// ------------------------------------------------- payment-path liveness

const tol = 10_000

fn allows(index: Int, previous: Int, observed: Int, from: Int, until: Int) {
  logic.index_allows_default(
    CanonConfig {
      originations_paused: False,
      index,
      index_observed_at: observed,
      index_previous_observed_at: previous,
    },
    tol,
    interval.between(from, until),
  )
}

/// (previous, observed, from, until) with previous <= observed <= until and from <= until.
fn history() {
  fuzz.map4(
    fuzz.int_between(0, 50_000),
    fuzz.int_between(0, 50_000),
    fuzz.int_between(0, 50_000),
    fuzz.int_between(0, 3_000),
    fn(prev, gap, ahead, width) {
      let observed = prev + gap
      let from = observed + ahead - 20_000
      (prev, observed, from, from + width)
    },
  )
}

// Rule A is sound: whatever is allowed has an index observed within the
// tolerance of the window's end.
test prop_liveness_allows_only_a_fresh_index_at_the_deadline(
  (prev, observed, from, until) via history(),
) {
  !allows(1_000, prev, observed, from, until) || until - observed <= tol
}

// Rule B after an outage (a gap above the tolerance): nothing is allowed
// before one recovery grace (tol / 2) has passed since the new observation.
test prop_liveness_waits_a_grace_after_an_outage(
  (prev, observed, from, until) via history(),
) {
  observed - prev <= tol || from >= observed + tol / 2 || !allows(
    1_000,
    prev,
    observed,
    from,
    until,
  )
}

// Narrowing the window never turns an allowed default action into a refused
// one: starting later or ending earlier only makes the index fresher.
test prop_liveness_is_monotone_in_the_window(
  ((prev, observed, from, until), cut) via fuzz.both(
    history(),
    fuzz.int_between(0, 3_000),
  ),
) {
  let shrink = cut % ( until - from + 1 )
  !allows(1_000, prev, observed, from, until) || and {
    allows(1_000, prev, observed, from + shrink, until),
    allows(1_000, prev, observed, from, until - shrink),
  }
}

// An unusable index (zero or negative) never allows a default action.
test prop_liveness_refuses_an_unusable_index(
  ((prev, observed, from, until), index) via fuzz.both(
    history(),
    fuzz.int_between(-1_000_000, 0),
  ),
) {
  !allows(index, prev, observed, from, until)
}

// ---------------------------------------------------------- validator

// Any payment that covers the installment is accepted, whichever installment
// it is. Overpaying is the payer's choice.
test prop_pay_accepts_any_amount_covering_the_installment(
  (amount, paid) via fuzz.both(
    fuzz.int_between(100_000_000, 10_000_000_000_000),
    fuzz.int_between(0, 2),
  ),
) {
  let d = lease(terms(False), paid)
  spend(d, Pay, pay_tx(d, amount))
}

// Any payment below the installment is rejected.
test prop_pay_rejects_any_underpayment(
  (amount, paid) via fuzz.both(
    fuzz.int_between(0, 99_999_999),
    fuzz.int_between(0, 2),
  ),
) fail {
  let d = lease(terms(False), paid)
  spend(d, Pay, pay_tx(d, amount))
}

// For any published index, paying exactly the indexed amount is accepted...
test prop_indexed_pay_accepts_the_exact_amount(
  index via fuzz.int_between(1, 100_000_000),
) {
  let d = lease(terms(True), 0)
  let due = logic.indexed(d.terms.installment, d.terms, d.origin_index, index)
  spend(
    d,
    Pay,
    Transaction {
      ..pay_tx(d, due),
      reference_inputs: [settings_observed(index, 0)],
    },
  )
}

// ... and one lovelace less is rejected.
test prop_indexed_pay_rejects_one_lovelace_less(
  index via fuzz.int_between(1, 100_000_000),
) fail {
  let d = lease(terms(True), 0)
  let due = logic.indexed(d.terms.installment, d.terms, d.origin_index, index)
  spend(
    d,
    Pay,
    Transaction {
      ..pay_tx(d, due - 1),
      reference_inputs: [settings_observed(index, 0)],
    },
  )
}

// A payment can never advance the counter by more than one installment.
test prop_pay_cannot_skip_an_installment(
  (amount, skip) via fuzz.both(
    fuzz.int_between(100_000_000, 1_000_000_000_000),
    fuzz.int_between(2, 5),
  ),
) fail {
  let d = lease(terms(False), 0)
  spend(
    d,
    Pay,
    Transaction {
      ..placeholder,
      inputs: [lease_input(d)],
      outputs: [
        ada_payment(amount),
        lease_output(LeaseDatum { ..d, paid: skip }),
      ],
    },
  )
}

fn declaring(d: LeaseDatum, from: Int, until: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    outputs: [
      lease_output(LeaseDatum { ..d, default_declared_at: Some(until) }),
    ],
  }
    |> between(from, until)
}

// Fixture schedule: installment 1 due at 1_000, grace 500. Any window that
// starts after 1_500 may declare a default on an unpaid fixed lease...
test prop_default_accepted_any_time_after_the_grace(
  (from, width) via fuzz.both(
    fuzz.int_between(1_501, 1_000_000_000),
    fuzz.int_between(0, 100_000),
  ),
) {
  let d = lease(terms(False), 0)
  spend(d, DeclareDefault, declaring(d, from, from + width))
}

// ... and no window that starts at or before it can.
test prop_default_rejected_any_time_before_the_grace_ends(
  (from, width) via fuzz.both(
    fuzz.int_between(-1_000_000, 1_500),
    fuzz.int_between(0, 100_000),
  ),
) fail {
  let d = lease(terms(False), 0)
  spend(d, DeclareDefault, declaring(d, from, from + width))
}
