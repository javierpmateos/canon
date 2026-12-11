// Attack scenarios for the `canon` validator.
//
// Each test starts from a transaction that canon.test.ak shows is ACCEPTED and
// changes one thing an attacker controls. Every test here must be REJECTED.
// The comment above each one states the attacker's goal.

use aiken/interval
use canon
use canon/fixtures.{
  ada_payment, attacker_policy, between, burn_state, key_address, lease,
  lease_input, lease_output, lease_value, lessee_key, lessor_key,
  lessor_token_input, originate_tx, other_ref, own_ref, pay_tx, payment, policy,
  script_address, seed, settings_history, settings_input, settings_input_under,
  settings_name, settings_observed, settings_policy, terms, thief_key, usd_terms,
  wallet_input,
}
use canon/logic
use canon/types.{
  Burn, DeclareDefault, LeaseDatum, LeaseTerms, Originate, Pay, Purchase, Return,
  SetPayout, Terminate,
}
use cardano/address.{Inline, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/script_context.{ScriptContext, Withdrawing}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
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

fn originate(tx: Transaction) -> Bool {
  mint(Originate { seed: seed() }, tx)
}

fn fixed() -> LeaseDatum {
  lease(terms(False), 0)
}

fn id() -> ByteArray {
  logic.lease_id(seed())
}

// ================================================================== origination

// Mint lease tokens without spending the seed, to clone an existing lease id.
test attack_originate_without_seed() fail {
  originate(Transaction { ..originate_tx(fixed()), inputs: [] })
}

// Mint a second lessor token: two people "own" the same lease.
test attack_originate_two_lessor_tokens() fail {
  let tx = originate_tx(fixed())
  originate(
    Transaction {
      ..tx,
      mint: from_asset(policy, logic.lessor_name(id()), 2)
        |> add(policy, logic.state_name(id()), 1),
    },
  )
}

// Mint an extra token under the Canon policy (e.g. a fake state token).
test attack_originate_extra_token() fail {
  let tx = originate_tx(fixed())
  originate(Transaction { ..tx, mint: tx.mint |> add(policy, "extra", 1) })
}

// Name the tokens after a different seed (an id someone else will use).
test attack_originate_foreign_id() fail {
  let other = logic.lease_id(other_ref())
  let tx = originate_tx(fixed())
  originate(
    Transaction {
      ..tx,
      mint: from_asset(policy, logic.lessor_name(other), 1)
        |> add(policy, logic.state_name(other), 1),
    },
  )
}

// Keep the state token in a wallet instead of the script: a "lease" that no
// rule governs.
test attack_originate_state_token_to_wallet() fail {
  let tx = originate_tx(fixed())
  expect [lease_out, lessor_out] = tx.outputs
  originate(
    Transaction {
      ..tx,
      outputs: [
        Output { ..lease_out, address: key_address(thief_key) },
        lessor_out,
      ],
    },
  )
}

// Start a lease with installments already marked as paid.
test attack_originate_preset_paid() fail {
  let d = LeaseDatum { ..fixed(), paid: 2 }
  originate(originate_tx(d))
}

// Start a lease already in default, to terminate it right away.
test attack_originate_preset_default() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(0) }
  originate(originate_tx(d))
}

// Record a lower origin index than Settings publishes: every indexed
// installment would be inflated.
test attack_originate_wrong_origin_index() fail {
  let d = LeaseDatum { ..lease(terms(True), 0), origin_index: 500 }
  originate(originate_tx(d))
}

// Originate while the protocol has paused originations.
test attack_originate_while_paused() fail {
  let tx = originate_tx(fixed())
  originate(
    Transaction { ..tx, reference_inputs: [settings_input(True, 1_000)] },
  )
}

// Bind a lessee who never agreed (no signature; the lessor did sign).
test attack_originate_without_lessee_signature() fail {
  originate(
    Transaction { ..originate_tx(fixed()), extra_signatories: [lessor_key] },
  )
}

// Bring Settings from a policy the attacker controls.
test attack_originate_with_fake_settings() fail {
  let tx = originate_tx(fixed())
  originate(
    Transaction {
      ..tx,
      reference_inputs: [settings_input_under(attacker_policy, False, 1_000, 0)],
    },
  )
}

// A lease that can be terminated the instant a default is declared.
test attack_originate_zero_termination_delay() fail {
  let t = LeaseTerms { ..terms(False), termination_delay: 0 }
  originate(originate_tx(lease(t, 0)))
}

// An indexed lease whose index may be arbitrarily stale.
test attack_originate_indexed_zero_tolerance() fail {
  let t = LeaseTerms { ..terms(True), index_tolerance: 0 }
  originate(originate_tx(lease(t, 0)))
}

// Use the Burn redeemer to mint.
test attack_burn_redeemer_mints() fail {
  mint(Burn, originate_tx(fixed()))
}

// ================================================================== payments

// Pay one lovelace less than the installment.
test attack_underpay_by_one() fail {
  spend(fixed(), Pay, pay_tx(fixed(), 99_999_999))
}

// Pay the base installment of an indexed lease, ignoring the index rise.
test attack_pay_indexed_without_index() fail {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..pay_tx(d, 100_000_000),
    reference_inputs: [settings_observed(1_500, 0)],
  }
  spend(d, Pay, tx)
}

// Pay an indexed lease with a fake, lower index.
test attack_pay_indexed_with_fake_settings() fail {
  let d = lease(terms(True), 0)
  let tx = Transaction {
    ..pay_tx(d, 50_000_000),
    reference_inputs: [settings_input_under(attacker_policy, False, 500, 0)],
  }
  spend(d, Pay, tx)
}

// Settings placed in the spent inputs instead of the reference inputs.
test attack_pay_indexed_settings_as_spent_input() fail {
  let d = lease(terms(True), 0)
  let tx = pay_tx(d, 100_000_000)
  spend(
    d,
    Pay,
    Transaction { ..tx, inputs: [settings_observed(1_000, 0), ..tx.inputs] },
  )
}

// Send the installment to the attacker instead of the lessor's payout.
test attack_pay_to_wrong_recipient() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [_, cont] = tx.outputs
  spend(
    d,
    Pay,
    Transaction {
      ..tx,
      outputs: [
        payment(key_address(thief_key), from_lovelace(100_000_000), own_ref()),
        cont,
      ],
    },
  )
}

// Same payment key as the payout but another stake credential.
test attack_pay_to_payout_with_other_stake() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [_, cont] = tx.outputs
  let redirected = address.from_verification_key(lessor_key)
    |> address.with_delegation_key(thief_key)
  spend(
    d,
    Pay,
    Transaction {
      ..tx,
      outputs: [
        payment(redirected, from_lovelace(100_000_000), own_ref()),
        cont,
      ],
    },
  )
}

// Pay without tagging the payment with the lease being paid.
test attack_pay_untagged() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [_, cont] = tx.outputs
  let untagged = Output {
    address: key_address(lessor_key),
    value: from_lovelace(100_000_000),
    datum: NoDatum,
    reference_script: None,
  }
  spend(d, Pay, Transaction { ..tx, outputs: [untagged, cont] })
}

// Double satisfaction: two leases with the same payout spent together, one
// payment output. The payment is tagged for the first lease; the second
// lease's validator must not accept it.
test attack_double_satisfaction_one_payment_two_leases() fail {
  let d = fixed()
  let other_id = logic.lease_id(other_ref())
  let d2 = LeaseDatum { ..d, lease_id: other_id }
  let raw2: Data = d2
  let second = Input {
    output_reference: other_ref(),
    output: Output {
      address: script_address(),
      value: from_lovelace(40_000_000)
        |> add(policy, logic.state_name(other_id), 1),
      datum: InlineDatum(raw2),
      reference_script: None,
    },
  }
  let raw2_next: Data = LeaseDatum { ..d2, paid: 1 }
  let second_next = Output { ..second.output, datum: InlineDatum(raw2_next) }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d), second],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1 }),
      second_next,
    ],
  }
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(d2),
    Pay,
    other_ref(),
    tx,
  )
}

// Mark two installments as paid while paying one.
test attack_pay_one_count_two() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, _] = tx.outputs
  spend(
    d,
    Pay,
    Transaction {
      ..tx,
      outputs: [p, lease_output(LeaseDatum { ..d, paid: 2 })],
    },
  )
}

// Swap the lessee while paying (e.g. to steal the purchase option).
test attack_pay_changes_lessee() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, _] = tx.outputs
  let changed = LeaseDatum { ..d, paid: 1, lessee: VerificationKey(thief_key) }
  spend(d, Pay, Transaction { ..tx, outputs: [p, lease_output(changed)] })
}

// Rewrite the schedule while paying (cheaper installments).
test attack_pay_changes_terms() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, _] = tx.outputs
  let changed = LeaseDatum {
    ..d,
    paid: 1,
    terms: LeaseTerms { ..d.terms, installment: 1_000_000 },
  }
  spend(d, Pay, Transaction { ..tx, outputs: [p, lease_output(changed)] })
}

// Redirect future payments while paying.
test attack_pay_changes_payout() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, _] = tx.outputs
  let changed = LeaseDatum { ..d, paid: 1, payout: key_address(thief_key) }
  spend(d, Pay, Transaction { ..tx, outputs: [p, lease_output(changed)] })
}

// Take part of the security deposit while paying.
test attack_pay_takes_deposit() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, cont] = tx.outputs
  let skimmed = Output {
    ..cont,
    value: from_lovelace(1_000_000)
      |> add(policy, logic.state_name(id()), 1),
  }
  spend(d, Pay, Transaction { ..tx, outputs: [p, skimmed] })
}

// Move the lease to an address the attacker controls.
test attack_pay_moves_lease_out_of_script() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, cont] = tx.outputs
  spend(
    d,
    Pay,
    Transaction {
      ..tx,
      outputs: [p, Output { ..cont, address: key_address(thief_key) }],
    },
  )
}

// Keep the script but attach the attacker's stake key (steals staking rewards
// on the deposit).
test attack_pay_changes_lease_stake_key() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  expect [p, cont] = tx.outputs
  let restaked = address.from_script(policy)
    |> address.with_delegation_key(thief_key)
  spend(
    d,
    Pay,
    Transaction { ..tx, outputs: [p, Output { ..cont, address: restaked }] },
  )
}

// Pay an installment beyond the last one (inflating `paid`).
test attack_pay_beyond_last() fail {
  let d = lease(terms(False), 3)
  spend(d, Pay, pay_tx(d, 100_000_000))
}

// Pay a stablecoin lease in ada.
test attack_pay_in_wrong_currency() fail {
  let d = lease(usd_terms(), 0)
  spend(d, Pay, pay_tx(d, 250_000_000))
}

// A look-alike UTxO at the script address without the state token.
test attack_fake_lease_without_state_token() fail {
  let d = fixed()
  let tx = pay_tx(d, 100_000_000)
  let fake = Input {
    output_reference: own_ref(),
    output: Output { ..lease_input(d).output, value: from_lovelace(40_000_000) },
  }
  spend(d, Pay, Transaction { ..tx, inputs: [fake] })
}

// Clear a declared default with a payment that does not catch up.
test attack_pay_clears_default_without_catching_up() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1, default_declared_at: None }),
    ],
  }
    |> between(2_000, 2_100)
  spend(d, Pay, tx)
}

// Cure a default by back-dating: an open-ended range hides the real time.
test attack_cure_without_upper_bound() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [
      ada_payment(100_000_000),
      lease_output(LeaseDatum { ..d, paid: 1, default_declared_at: None }),
    ],
  }
  spend(d, Pay, tx)
}

// ================================================================== end of lease

fn closing(d: LeaseDatum, outputs) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs,
    mint: burn_state(),
    extra_signatories: [lessee_key],
  }
}

test attack_purchase_before_last_installment() fail {
  let d = lease(terms(False), 2)
  spend(d, Purchase, closing(d, [ada_payment(50_000_000)]))
}

test attack_purchase_by_third_party() fail {
  let d = lease(terms(False), 3)
  spend(
    d,
    Purchase,
    Transaction {
      ..closing(d, [ada_payment(50_000_000)]),
      extra_signatories: [thief_key],
    },
  )
}

test attack_purchase_underpaid() fail {
  let d = lease(terms(False), 3)
  spend(d, Purchase, closing(d, [ada_payment(49_999_999)]))
}

test attack_purchase_indexed_at_base_price() fail {
  let d = lease(terms(True), 3)
  spend(
    d,
    Purchase,
    Transaction {
      ..closing(d, [ada_payment(50_000_000)]),
      reference_inputs: [settings_observed(1_200, 0)],
    },
  )
}

// Close the lease but keep the state token alive somewhere.
test attack_purchase_without_burning_state() fail {
  let d = lease(terms(False), 3)
  spend(
    d,
    Purchase,
    Transaction {
      ..closing(d, [ada_payment(50_000_000)]),
      mint: from_lovelace(0),
    },
  )
}

test attack_return_before_last_installment() fail {
  let d = lease(terms(False), 2)
  spend(d, Return, closing(d, []))
}

test attack_return_by_third_party() fail {
  let d = lease(terms(False), 3)
  spend(
    d,
    Return,
    Transaction { ..closing(d, []), extra_signatories: [thief_key] },
  )
}

// ================================================================== default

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

// Declare exactly at due + grace (paying on the last tolerated instant is
// not arrears).
test attack_declare_at_end_of_grace() fail {
  spend(fixed(), DeclareDefault, declaring(fixed(), 1_500, 1_600))
}

// Declare with an open-ended range (no proof that time has passed).
test attack_declare_without_lower_bound() fail {
  let tx = declaring(fixed(), 1_501, 1_600)
  spend(
    fixed(),
    DeclareDefault,
    Transaction { ..tx, validity_range: interval.before(1_600) },
  )
}

// Declare without holding the lessor token.
test attack_declare_by_third_party() fail {
  let tx = declaring(fixed(), 1_501, 1_600)
  spend(
    fixed(),
    DeclareDefault,
    Transaction { ..tx, inputs: [lease_input(fixed())] },
  )
}

// Back-date the declaration to shorten the termination delay.
test attack_declare_backdated() fail {
  let d = fixed()
  let tx = declaring(d, 1_501, 1_600)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..tx,
      outputs: [
        lease_output(LeaseDatum { ..d, default_declared_at: Some(1_501) }),
      ],
    },
  )
}

// Declare twice (re-starting or moving the declaration time).
test attack_declare_twice() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  spend(d, DeclareDefault, declaring(d, 1_701, 1_800))
}

// Declare on a fully paid lease.
test attack_declare_when_fully_paid() fail {
  let d = lease(terms(False), 3)
  spend(d, DeclareDefault, declaring(d, 9_000, 9_100))
}

// ERC-8348 liveness: the index is stale (observed at 0, tolerance 10_000,
// now 20_000), so the lessee may have been unable to pay.
test attack_declare_while_index_stale() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 20_000, 20_100),
      reference_inputs: [settings_observed(1_000, 0)],
    },
  )
}

// Declare with a fake "fresh" index from an attacker's Settings.
test attack_declare_with_fake_fresh_index() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 20_000, 20_100),
      reference_inputs: [
        settings_input_under(attacker_policy, False, 1_000, 19_000),
      ],
    },
  )
}

fn terminating(d: LeaseDatum, from: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    mint: burn_state(),
  }
    |> between(from, from + 100)
}

test attack_terminate_without_declaration() fail {
  spend(fixed(), Terminate, terminating(fixed(), 9_000))
}

test attack_terminate_before_delay() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  spend(d, Terminate, terminating(d, 3_600))
}

test attack_terminate_by_third_party() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  let tx = terminating(d, 3_601)
  spend(d, Terminate, Transaction { ..tx, inputs: [lease_input(d)] })
}

// Terminate but keep the lease alive (state token not burned).
test attack_terminate_without_burning_state() fail {
  let d = LeaseDatum { ..fixed(), default_declared_at: Some(1_600) }
  spend(
    d,
    Terminate,
    Transaction { ..terminating(d, 3_601), mint: from_lovelace(0) },
  )
}

// ================================================================== lessor position

test attack_set_payout_by_third_party() fail {
  let d = lease(terms(False), 1)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d)],
    outputs: [lease_output(LeaseDatum { ..d, payout: key_address(thief_key) })],
  }
  spend(d, SetPayout { payout: key_address(thief_key) }, tx)
}

// A forged "lessor token" under another policy.
test attack_set_payout_with_forged_lessor_token() fail {
  let d = lease(terms(False), 1)
  let forged = wallet_input(
    OutputReference {
      transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    thief_key,
    from_lovelace(2_000_000)
      |> add(attacker_policy, logic.lessor_name(id()), 1),
  )
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d), forged],
    outputs: [lease_output(LeaseDatum { ..d, payout: key_address(thief_key) })],
  }
  spend(d, SetPayout { payout: key_address(thief_key) }, tx)
}

// Redirect payout and, in the same move, mark installments as paid.
test attack_set_payout_also_changes_paid() fail {
  let d = lease(terms(False), 1)
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    outputs: [
      lease_output(LeaseDatum { ..d, payout: key_address(lessee_key), paid: 3 }),
    ],
  }
  spend(d, SetPayout { payout: key_address(lessee_key) }, tx)
}

// ================================================================== other purposes

test attack_other_purpose() fail {
  canon.canon.else(
    settings_policy,
    settings_name,
    ScriptContext {
      transaction: placeholder,
      redeemer: Pay,
      info: Withdrawing(address.Script(policy)),
    },
  )
}

// Keep imports used even if a scenario above is removed.
test fixtures_sanity() {
  and {
    lease_value() == (
      from_lovelace(40_000_000) |> add(policy, logic.state_name(id()), 1)
    ),
    Inline(VerificationKey(thief_key)) != Inline(VerificationKey(lessor_key)),
  }
}

// Originate against a Settings index of 0: indexed amounts would divide by
// zero later. Added after mutation testing showed that no test protected the
// `settings.index > 0` check.
test attack_originate_with_zero_index() fail {
  let d = LeaseDatum { ..lease(terms(True), 0), origin_index: 0 }
  let tx = originate_tx(d)
  originate(Transaction { ..tx, reference_inputs: [settings_input(False, 0)] })
}

// Mint the lessor token under another lease's name (the state token is right):
// the lessor position would point at a different lease.
test attack_originate_lessor_token_foreign_name() fail {
  let other = logic.lease_id(other_ref())
  let tx = originate_tx(fixed())
  expect [lease_out, lessor_out] = tx.outputs
  // Everything else consistent: the forged token goes to the signing lessor.
  originate(
    Transaction {
      ..tx,
      outputs: [
        lease_out,
        Output {
          ..lessor_out,
          value: from_lovelace(2_000_000)
            |> add(policy, logic.lessor_name(other), 1),
        },
      ],
      mint: from_asset(policy, logic.lessor_name(other), 1)
        |> add(policy, logic.state_name(id()), 1),
    },
  )
}

// Attach a reference script to the lease UTxO (bloats it and its min-ada,
// and nothing should ride along with the lessee's deposit).
test attack_originate_with_reference_script() fail {
  let tx = originate_tx(fixed())
  expect [lease_out, lessor_out] = tx.outputs
  originate(
    Transaction {
      ..tx,
      outputs: [
        Output { ..lease_out, reference_script: Some(attacker_policy) },
        lessor_out,
      ],
    },
  )
}

// Write another lease's id in the datum: the lease could never be spent (its
// state token would not match), locking the deposit for good.
test attack_originate_mismatched_datum_id() fail {
  let d = LeaseDatum { ..fixed(), lease_id: logic.lease_id(other_ref()) }
  let tx = originate_tx(fixed())
  expect [_, lessor_out] = tx.outputs
  originate(Transaction { ..tx, outputs: [lease_output(d), lessor_out] })
}

// ------------------------------------------------------------------ term checks
// Each one breaks a single term of an otherwise valid origination.

test attack_originate_zero_installment() fail {
  originate(
    originate_tx(lease(LeaseTerms { ..terms(False), installment: 0 }, 0)),
  )
}

test attack_originate_zero_installments() fail {
  originate(
    originate_tx(lease(LeaseTerms { ..terms(False), installments: 0 }, 0)),
  )
}

test attack_originate_zero_period() fail {
  originate(originate_tx(lease(LeaseTerms { ..terms(False), period: 0 }, 0)))
}

test attack_originate_negative_grace() fail {
  originate(originate_tx(lease(LeaseTerms { ..terms(False), grace: -1 }, 0)))
}

test attack_originate_negative_purchase_price() fail {
  originate(
    originate_tx(lease(LeaseTerms { ..terms(False), purchase_price: -1 }, 0)),
  )
}

// Close by Return and keep the state token alive somewhere.
test attack_return_without_burning_state() fail {
  let d = lease(terms(False), 3)
  spend(d, Return, Transaction { ..closing(d, []), mint: from_lovelace(0) })
}

// Attach a reference script to the continuing lease output: it would make
// every later spend of the lease carry its cost.
test attack_pay_attaches_reference_script() fail {
  let d = lease(terms(False), 0)
  let tx = pay_tx(d, 100_000_000)
  expect [payment_out, lease_out] = tx.outputs
  spend(
    d,
    Pay,
    Transaction {
      ..tx,
      outputs: [
        payment_out,
        Output { ..lease_out, reference_script: Some(attacker_policy) },
      ],
    },
  )
}

// ------------------------------------------------------------------ liveness
// ERC-8348 payment-path liveness (EIP PR #2140) applied to Canon. Fixture
// tolerance 10_000 ms, so the recovery grace is 5_000 ms.

// Rule A at the upper bound: open the window while the index is fresh (10_900)
// and keep it open until it is stale (20_000).
test attack_declare_with_a_window_opened_while_fresh() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 10_900, 20_000),
      reference_inputs: [settings_observed(1_000, 1_000)],
    },
  )
}

// Rule B: the index came back at 20_000 after an outage (previous at 0); one
// millisecond before the grace ends.
test attack_declare_during_the_recovery_grace() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 24_999, 25_100),
      reference_inputs: [settings_history(1_000, 0, 20_000)],
    },
  )
}

// Rule B: the previous update predates the grace window, but the gap to the
// current one (10_001) exceeds the tolerance, so the index was stale between.
test attack_declare_right_after_a_gap_above_tolerance() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 20_001, 20_100),
      reference_inputs: [settings_history(1_000, 9_999, 20_000)],
    },
  )
}

// An unusable (zero) index closes the payment path, so no default either.
test attack_declare_with_a_zero_index() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 1_501, 1_600),
      reference_inputs: [settings_observed(0, 1_000)],
    },
  )
}

// A zero index would make an indexed installment free.
test attack_pay_indexed_with_a_zero_index() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    Pay,
    Transaction { ..pay_tx(d, 0), reference_inputs: [settings_observed(0, 0)] },
  )
}

fn terminating_indexed(d: LeaseDatum, settings) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), lessor_token_input()],
    reference_inputs: [settings],
    mint: burn_state(),
  }
    |> between(30_000, 30_100)
}

fn declared_indexed() -> LeaseDatum {
  LeaseDatum { ..lease(terms(True), 0), default_declared_at: Some(1_600) }
}

// Termination for default is a default action too (rule A).
test attack_terminate_while_index_stale() fail {
  let d = declared_indexed()
  spend(d, Terminate, terminating_indexed(d, settings_observed(1_000, 1_000)))
}

// ... and rule B: the index came back at 28_000 after an outage.
test attack_terminate_during_the_recovery_grace() fail {
  let d = declared_indexed()
  spend(
    d,
    Terminate,
    terminating_indexed(d, settings_history(1_000, 0, 28_000)),
  )
}

// A tolerance of 1 ms would leave no room for a recovery grace.
test attack_originate_indexed_tolerance_one() fail {
  let t = LeaseTerms { ..terms(True), index_tolerance: 1 }
  originate(originate_tx(lease(t, 0)))
}

// Rule B: regular updates, but the known history (from 15_002) is shorter
// than the grace window (from 15_001). Nothing proves the index was fresh at
// 15_001, so the rule fails closed.
test attack_declare_with_history_shorter_than_the_grace() fail {
  let d = lease(terms(True), 0)
  spend(
    d,
    DeclareDefault,
    Transaction {
      ..declaring(d, 20_001, 20_100),
      reference_inputs: [settings_history(1_000, 15_002, 20_000)],
    },
  )
}
