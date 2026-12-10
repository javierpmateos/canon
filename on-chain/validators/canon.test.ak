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
  own_ref, pay_tx, payment, policy, seed, settings_name, settings_observed,
  settings_policy, terms, usd_name, usd_policy, usd_terms,
}
use canon/logic
use canon/types.{
  Burn, DeclareDefault, LeaseDatum, Originate, Pay, Purchase, Return, SetPayout,
  Terminate,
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
