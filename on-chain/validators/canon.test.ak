use aiken/primitive/bytearray
// Behaviour of the `canon` validator on the paths a real lease goes through.
// Attack scenarios live in canon_security.test.ak.
//
// Fixture lease (canon/fixtures): 3 installments of 100 ada due at t = 1000,
// 2000 and 3000 ms, 500 ms grace, 2000 ms termination delay, purchase option
// at 50 ada, origin index 1000.

use canon
use canon/fixtures.{
  ada_payment, between, burn_state, key_address, lease, lease_input,
  lease_output, lessee_key, lessor_key, lessor_token_input, originate_tx,
  own_ref, pay_tx, payment, policy, seed, settings_history, settings_input,
  settings_name, settings_observed, settings_policy, terms, usd_name, usd_policy,
  usd_terms,
}
use canon/logic
use canon/types.{
  Burn, DeclareDefault, LeaseDatum, LeaseTerms, Originate, Pay, Purchase, Return,
  SetPayout, Terminate,
}
use cardano/assets.{from_asset, from_lovelace}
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

fn mint(action, tx: Transaction) -> Bool {
  canon.canon.mint(settings_policy, settings_name, action, policy, tx)
}

// ------------------------------------------------------------------ origination

test originate_fixed_lease() {
  mint(Originate { seed: seed() }, originate_tx(lease(terms(False), 0)))
}

test originate_indexed_lease() {
  mint(Originate { seed: seed() }, originate_tx(lease(terms(True), 0)))
}

test lease_id_is_28_bytes_and_names_differ() {
  let id = logic.lease_id(seed())
  and {
    bytearray.length(id) == 28,
    logic.lessor_name(id) != logic.state_name(id),
  }
}

// ------------------------------------------------------------------ payments

test pay_first_installment() {
  spend(
    lease(terms(False), 0),
    Pay,
    pay_tx(lease(terms(False), 0), 100_000_000),
  )
}

test pay_last_installment() {
  spend(
    lease(terms(False), 2),
    Pay,
    pay_tx(lease(terms(False), 2), 100_000_000),
  )
}

test anyone_may_pay_for_the_lessee() {
  // pay_tx carries no signature at all.
  let tx = pay_tx(lease(terms(False), 0), 100_000_000)
  tx.extra_signatories == [] && spend(lease(terms(False), 0), Pay, tx)
}

test pay_in_a_stablecoin() {
  let d = lease(usd_terms(), 0)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      payment(
        key_address(lessor_key),
        from_asset(usd_policy, usd_name, 250_000_000),
        own_ref(),
      ),
      lease_output(LeaseDatum { ..d, paid: 1 }),
    ],
  }
  spend(d, Pay, tx)
}

test pay_indexed_installment_after_index_rises() {
  // Index 1000 -> 1500: the installment becomes 150 ada.
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..pay_tx(d, 150_000_000),
    reference_inputs: [settings_observed(1_500, 0)],
  }
  spend(d, Pay, tx)
}

test pay_indexed_installment_after_index_falls() {
  // Index 1000 -> 800: the installment becomes 80 ada.
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..pay_tx(d, 80_000_000),
    reference_inputs: [settings_observed(800, 0)],
  }
  spend(d, Pay, tx)
}

test indexation_rounds_up_for_the_lessor() {
  // 100_000_001 * 1003 / 1000 = 100_300_001.003 -> 100_300_002.
  let t = terms(True)
  and {
    logic.indexed(100_000_001, t, 1_000, 1_003) == 100_300_002,
    logic.indexed(100_000_000, t, 1_000, 1_003) == 100_300_000,
    logic.indexed(100_000_001, terms(False), 1_000, 1_003) == 100_000_001,
  }
}

test overpaying_is_allowed() {
  spend(
    lease(terms(False), 0),
    Pay,
    pay_tx(lease(terms(False), 0), 120_000_000),
  )
}

// ------------------------------------------------------------------ end of lease

fn closing_tx(d: LeaseDatum, outputs) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs,
    mint: burn_state(),
    extra_signatories: [lessee_key],
  }
}

test purchase_after_last_installment() {
  let d = lease(terms(False), 3)
  spend(d, Purchase, closing_tx(d, [ada_payment(50_000_000)]))
}

test purchase_indexed_price() {
  let d = lease(terms(True), 3)
  let tx = Transaction {
    ..closing_tx(d, [ada_payment(60_000_000)]),
    reference_inputs: [settings_observed(1_200, 0)],
  }
  spend(d, Purchase, tx)
}

test return_after_last_installment() {
  let d = lease(terms(False), 3)
  spend(d, Return, closing_tx(d, []))
}

// ------------------------------------------------------------------ default

fn declare_tx(d: LeaseDatum, from: Int, until: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    outputs: [
      lease_output(LeaseDatum { ..d, default_declared_at: Some(until) }),
    ],
  }
    |> between(from, until)
}

test declare_default_after_grace() {
  // Installment 1 due at 1000, grace 500: declarable from 1501.
  let d = lease(terms(False), 0)
  spend(d, DeclareDefault, declare_tx(d, 1_501, 1_600))
}

test declare_default_with_fresh_index() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 1_501, 1_600),
    reference_inputs: [settings_observed(1_000, 1_000)],
  }
  spend(d, DeclareDefault, tx)
}

test paying_everything_due_cures_the_default() {
  // Default declared at 1600 with installment 1 unpaid. Paying it before
  // installment 2 falls due (2000) brings the lease back to good standing.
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
    |> between(1_700, 1_900)
  spend(d, Pay, tx)
}

test partial_catch_up_keeps_the_default() {
  // At 2100 installments 1 and 2 are due; paying only the first leaves the
  // lease in default.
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
    |> between(2_000, 2_100)
  spend(d, Pay, tx)
}

test terminate_after_delay() {
  // Declared at 1600, delay 2000: terminable from 3601.
  let d = LeaseDatum {
    ..lease(terms(False), 0),
    default_declared_at: Some(1_600),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    mint: burn_state(),
  }
    |> between(3_601, 3_700)
  spend(d, Terminate, tx)
}

// ------------------------------------------------------------------ lessor position

test lessor_redirects_payments() {
  let d = lease(terms(False), 1)
  let new_payout = key_address(lessee_key)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    outputs: [lease_output(LeaseDatum { ..d, payout: new_payout })],
  }
  spend(d, SetPayout { payout: new_payout }, tx)
}

test holder_may_burn_a_lessor_token() {
  mint(
    Burn,
    Transaction {
      ..placeholder,
      mint: from_asset(policy, logic.lessor_name(logic.lease_id(seed())), -1),
    },
  )
}

test burn_with_nothing_minted_is_vacuous() {
  // An empty burn proves nothing and harms nothing: it only runs when some
  // token of the policy is in the mint field anyway.
  mint(Burn, Transaction { ..placeholder, mint: from_lovelace(0) })
}

// Cross-checked against the off-chain derivation (off-chain/src/canon.test.ts).
test lease_id_known_vector() {
  logic.lease_id(
    OutputReference {
      transaction_id: #"aa00000000000000000000000000000000000000000000000000000000000000",
      output_index: 1,
    },
  ) == #"24d5dc50f1be2d6492ef017bdb8a77ff8451b521c3d49f11e9359f85"
}

// Boundary of `settings.index > 0`: the smallest valid index.
test originate_with_index_one() {
  let d = LeaseDatum { ..lease(terms(True), 0), origin_index: 1 }
  let tx = originate_tx(d)
  mint(
    Originate { seed: seed() },
    Transaction { ..tx, reference_inputs: [settings_input(False, 1)] },
  )
}

// Boundary of the cure rule: the transaction is valid up to exactly 2000, the
// due time of installment 2. Paying on the due date is not arrears (ERC-8348),
// so after paying installment 1 nothing is overdue and the default is cured.
test cure_at_the_exact_due_time_of_the_next_installment() {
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
    |> between(1_900, 2_000)
  spend(d, Pay, tx)
}

// Boundaries of every term check at origination: the smallest values the
// validator accepts (one installment of one unit, one ms period, no grace,
// free purchase option, 1 ms termination delay, 2 ms index tolerance so the
// recovery grace is 1 ms).
test originate_with_minimal_terms() {
  let t = LeaseTerms {
    ..terms(True),
    installment: 1,
    installments: 1,
    period: 1,
    grace: 0,
    purchase_price: 0,
    termination_delay: 1,
    index_tolerance: 2,
  }
  originate_ok(lease(t, 0))
}

fn originate_ok(d: LeaseDatum) -> Bool {
  mint(Originate { seed: seed() }, originate_tx(d))
}

// Boundary of liveness rule A: the index is judged at the upper bound, and an
// index observed exactly `index_tolerance` before it still counts as fresh
// (tolerance 10_000, observed at 1_000, window up to 11_000).
test declare_default_with_index_at_the_tolerance_limit() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 10_900, 11_000),
    reference_inputs: [settings_observed(1_000, 1_000)],
  }
  spend(d, DeclareDefault, tx)
}

// Rule B: after an outage (previous observation at 0, current at 20_000, a
// gap above the 10_000 tolerance) the index must stay fresh for the recovery
// grace (5_000) before a default: the window must start at 25_000 or later.
test declare_default_after_the_recovery_grace() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 25_000, 25_100),
    reference_inputs: [settings_history(1_000, 0, 20_000)],
  }
  spend(d, DeclareDefault, tx)
}

// Rule B with regular updates: a gap within the tolerance needs no wait, the
// previous observation already covers the grace window.
test declare_default_right_after_a_regular_update() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 20_001, 20_100),
    reference_inputs: [settings_history(1_000, 12_000, 20_000)],
  }
  spend(d, DeclareDefault, tx)
}

fn terminate_indexed_tx(d: LeaseDatum, settings) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    reference_inputs: [settings],
    mint: burn_state(),
  }
    |> between(30_000, 30_100)
}

test terminate_indexed_lease_with_fresh_index() {
  let d = LeaseDatum {
    ..lease(terms(True), 0),
    default_declared_at: Some(1_600),
  }
  spend(d, Terminate, terminate_indexed_tx(d, settings_observed(1_000, 25_000)))
}

// Boundary of the usable-index check when paying: index 1 is the smallest
// usable value. 100 ada × 1 / 1000 = 0.1 ada.
test pay_indexed_installment_at_index_one() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..pay_tx(d, 100_000),
    reference_inputs: [settings_observed(1, 0)],
  }
  spend(d, Pay, tx)
}

// Rule B boundaries (tolerance 10_000, grace 5_000, window starting at 20_001
// so the grace window starts at 15_001):
// the previous observation exactly at the start of the grace window...
test declare_default_with_previous_observation_at_grace_start() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 20_001, 20_100),
    reference_inputs: [settings_history(1_000, 15_001, 20_000)],
  }
  spend(d, DeclareDefault, tx)
}

// ... and a gap between observations of exactly the tolerance.
test declare_default_after_a_gap_equal_to_the_tolerance() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 20_001, 20_100),
    reference_inputs: [settings_history(1_000, 10_000, 20_000)],
  }
  spend(d, DeclareDefault, tx)
}

// Boundary of the usable-index check for default actions.
test declare_default_with_index_one() {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..declare_tx(d, 1_501, 1_600),
    reference_inputs: [settings_observed(1, 1_000)],
  }
  spend(d, DeclareDefault, tx)
}
