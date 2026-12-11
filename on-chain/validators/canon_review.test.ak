use aiken/collection/list
// Regression tests from an independent review of the validator.
//
// The review was run by a separate agent that had not written the code, with
// the repository's own fixtures. It found one serious hole (an unpayable
// payout address), one hardening issue (the lessor token locked inside the
// lease) and five checks that no test guarded: each of those was weakened by
// hand and the whole suite still passed. Every test below fails, or passes
// when it must not, on the code before the fix or under that weakening.

use canon
use canon/fixtures.{
  ada_payment, between, burn_state, key_address, lease, lease_input,
  lease_output, lessee_key, lessor_key, lessor_token_input, originate_tx,
  other_ref, own_ref, payment, policy, script_address, seed, settings_input,
  settings_name, settings_policy, terms, thief_key, wallet_input,
}
use canon/logic
use canon/types.{
  DeclareDefault, LeaseDatum, Originate, Pay, Purchase, Return, SetPayout,
}
use cardano/address.{
  Address, Inline, Pointer, Script, VerificationKey, from_verification_key,
  with_delegation_key,
}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}

fn spend_at(
  d: LeaseDatum,
  action,
  ref: OutputReference,
  tx: Transaction,
) -> Bool {
  canon.canon.spend(settings_policy, settings_name, Some(d), action, ref, tx)
}

fn spend(d: LeaseDatum, action, tx: Transaction) -> Bool {
  spend_at(d, action, own_ref(), tx)
}

fn mint(action, tx: Transaction) -> Bool {
  canon.canon.mint(settings_policy, settings_name, action, policy, tx)
}

fn set_payout(d: LeaseDatum, payout: Address) -> Bool {
  spend(
    d,
    SetPayout { payout },
    Transaction {
      ..placeholder,
      inputs: [lease_input(d), lessor_token_input()],
      outputs: [lease_output(LeaseDatum { ..d, payout })],
    },
  )
}

/// An origination where the payout's own key signs and receives the lessor
/// token, so only the payout's shape decides the outcome.
fn originate_paying(payout: Address) -> Bool {
  let d = LeaseDatum { ..lease(terms(False), 0), payout }
  let base = originate_tx(d)
  expect [lease_out, lessor_out] = base.outputs
  let signer = when payout.payment_credential is {
    VerificationKey(k) -> [k]
    Script(_) -> []
  }
  mint(
    Originate { seed: seed() },
    Transaction {
      ..base,
      outputs: [lease_out, Output { ..lessor_out, address: payout }],
      extra_signatories: list.concat([lessee_key], signer),
    },
  )
}

/// The default origination, with the lessor token sent to `to` and the
/// given signatures.
fn originate_signed(to: Address, signatories: List<ByteArray>) -> Bool {
  let base = originate_tx(lease(terms(False), 0))
  expect [lease_out, lessor_out] = base.outputs
  mint(
    Originate { seed: seed() },
    Transaction {
      ..base,
      outputs: [lease_out, Output { ..lessor_out, address: to }],
      extra_signatories: signatories,
    },
  )
}

// =========================================== V1: a payout no payment can reach
//
// Before the fix the lessor could set a payout address no ledger output can
// carry. Every Pay then failed, and after the grace the lessor could default
// and terminate a lessee who wanted to pay, keeping the deposit.

/// A 1-byte key hash: valid as Plutus data, impossible on the ledger.
fn short_key_hash() -> Address {
  Address { payment_credential: VerificationKey(#"00"), stake_credential: None }
}

/// A 28-byte payment key with a 1-byte stake key.
fn short_stake_hash() -> Address {
  key_address(lessor_key)
    |> with_delegation_key(#"00")
}

/// Pointer stake references are deprecated and resolve to nothing.
fn pointer_stake() -> Address {
  Address {
    ..key_address(lessor_key),
    stake_credential: Some(
      Pointer { slot_number: 1, transaction_index: 0, certificate_index: 0 },
    ),
  }
}

test review_set_payout_short_key_hash() fail {
  set_payout(lease(terms(False), 0), short_key_hash())
}

test review_set_payout_short_script_hash() fail {
  set_payout(
    lease(terms(False), 0),
    Address { payment_credential: Script(#"abcd"), stake_credential: None },
  )
}

test review_set_payout_short_stake_hash() fail {
  set_payout(lease(terms(False), 0), short_stake_hash())
}

test review_set_payout_pointer_stake() fail {
  set_payout(lease(terms(False), 0), pointer_stake())
}

test review_originate_with_unpayable_payout() fail {
  originate_paying(short_key_hash())
}

// Controls: the check accepts every address a real lessor would use.
test review_set_payout_key_with_stake_key() {
  set_payout(
    lease(terms(False), 0),
    from_verification_key(lessor_key) |> with_delegation_key(lessee_key),
  )
}

test review_set_payout_script_with_inline_script_stake() {
  set_payout(
    lease(terms(False), 0),
    Address {
      payment_credential: Script(policy),
      stake_credential: Some(Inline(Script(policy))),
    },
  )
}

// ======================================= Two-party origination (follow-up)
//
// A second review noted that the lessee, who builds the origination, could
// name the lessor's address as payout and keep the lessor token, then redirect
// the payments. The payout's key now signs and receives the lessor token.

test two_party_lessor_signs_and_holds_the_token() {
  originate_signed(key_address(lessor_key), [lessee_key, lessor_key])
}

test two_party_without_the_lessors_signature() fail {
  originate_signed(key_address(lessor_key), [lessee_key])
}

// The 9.4 scenario: payments named to the lessor, token kept by the lessee.
test two_party_lessee_keeps_the_lessor_token() fail {
  originate_signed(key_address(lessee_key), [lessee_key, lessor_key])
}

// The lessee pays the lessor something, so an output does reach the lessor's
// key, but keeps the lessor token: the token itself must go to that key.
test two_party_lessor_paid_but_token_kept() fail {
  let base = originate_tx(lease(terms(False), 0))
  expect [lease_out, lessor_out] = base.outputs
  mint(
    Originate { seed: seed() },
    Transaction {
      ..base,
      outputs: [
        lease_out,
        Output { ..lessor_out, address: key_address(lessee_key) },
        Output {
          address: key_address(lessor_key),
          value: from_lovelace(2_000_000),
          datum: NoDatum,
          reference_script: None,
        },
      ],
    },
  )
}

test two_party_lessor_token_to_a_third_key() fail {
  originate_signed(key_address(thief_key), [lessee_key, lessor_key, thief_key])
}

// The payout's stake part is free: only its key must match.
test two_party_lessor_token_to_the_same_key_other_stake() {
  originate_signed(
    from_verification_key(lessor_key) |> with_delegation_key(lessee_key),
    [lessee_key, lessor_key],
  )
}

// A lessee may be its own lessor (one key signs once): the demo's case.
test two_party_lessee_is_its_own_lessor() {
  originate_paying(key_address(lessee_key))
}

// A script payout cannot sign: it receives the lessor position afterwards.
test two_party_originate_paying_a_script() fail {
  originate_paying(script_address())
}

// The exploit path, end to end: with a reachable payout the default is only
// possible because the lessee did not pay, never because it could not.
test review_unpayable_payout_cannot_be_reached_by_default() fail {
  let d = lease(terms(False), 0)
  and {
    set_payout(d, short_key_hash()),
    spend(
      LeaseDatum { ..d, payout: short_key_hash() },
      DeclareDefault,
      Transaction {
        ..placeholder,
        inputs: [
          lease_input(LeaseDatum { ..d, payout: short_key_hash() }),
          lessor_token_input(),
        ],
        outputs: [
          lease_output(
            LeaseDatum {
              ..d,
              payout: short_key_hash(),
              default_declared_at: Some(1_600),
            },
          ),
        ],
      }
        |> between(1_501, 1_600),
    ),
  }
}

// ============================ V3: the lessor token locked inside the lease
//
// Before the fix an origination could lock the lessor token in the lease UTxO,
// and then anyone spending the lease passed the lessor check.
test review_originate_with_lessor_token_inside_lease() fail {
  let base = originate_tx(lease(terms(False), 0))
  expect [lease_out, _lessor_out] = base.outputs
  let out = Output {
    ..lease_out,
    value: lease_out.value
      |> add(policy, logic.lessor_name(logic.lease_id(seed())), 1),
  }
  mint(Originate { seed: seed() }, Transaction { ..base, outputs: [out] })
}

// ================================================ Checks no test guarded
//
// Each was weakened by hand and the whole suite still passed.

// G1. Paying the last installment always clears a declared default, even when
// the window ends after where installment n + 1 would fall. Without it, a fully
// paid lease could stay in default and be terminated.
test review_last_installment_cures_late() {
  let d = LeaseDatum {
    ..lease(terms(False), 2),
    default_declared_at: Some(1_600),
  }
  spend(
    d,
    Pay,
    Transaction {
      ..placeholder,
      inputs: [lease_input(d)],
      outputs: [
        ada_payment(100_000_000),
        lease_output(LeaseDatum { ..d, paid: 3, default_declared_at: None }),
      ],
    }
      |> between(4_100, 4_200),
  )
}

// G2. A look-alike UTxO (no state token) spent next to a genuine Return that
// does burn the real state token: the burn must not cover the fake.
test review_fake_lease_rides_on_a_real_burn() fail {
  let real = lease(terms(False), 3)
  let fake_d = LeaseDatum { ..real, lessee: VerificationKey(thief_key) }
  let fake_raw: Data = fake_d
  let fake = Input {
    output_reference: other_ref(),
    output: Output {
      ..lease_input(fake_d).output,
      value: from_lovelace(40_000_000),
      datum: InlineDatum(fake_raw),
    },
  }
  spend_at(
    fake_d,
    Return,
    other_ref(),
    Transaction {
      ..placeholder,
      inputs: [lease_input(real), fake],
      mint: burn_state(),
      extra_signatories: [lessee_key, thief_key],
    },
  )
}

// G3. The lessor token only referenced, not spent, does not make a lessor.
test review_lessor_token_as_reference_input() fail {
  let d = lease(terms(False), 1)
  spend(
    d,
    SetPayout { payout: key_address(thief_key) },
    Transaction {
      ..placeholder,
      inputs: [lease_input(d)],
      reference_inputs: [lessor_token_input()],
      outputs: [
        lease_output(LeaseDatum { ..d, payout: key_address(thief_key) }),
      ],
    },
  )
}

// G4. The seed only referenced stays unspent, so its id could be minted again.
test review_seed_as_reference_input() fail {
  let base = originate_tx(lease(terms(False), 0))
  expect [seed_in] = base.inputs
  mint(
    Originate { seed: seed() },
    Transaction {
      ..base,
      inputs: [
        wallet_input(other_ref(), lessee_key, from_lovelace(500_000_000)),
      ],
      reference_inputs: [seed_in, settings_input(False, 1_000)],
    },
  )
}

// G5. The purchase price must be tagged with this lease: a payment tagged for
// another lease cannot settle both (double satisfaction on Purchase).
test review_purchase_paid_with_another_leases_tag() fail {
  let d = lease(terms(False), 3)
  spend(
    d,
    Purchase,
    Transaction {
      ..placeholder,
      inputs: [lease_input(d)],
      outputs: [
        payment(key_address(lessor_key), from_lovelace(50_000_000), other_ref()),
      ],
      mint: burn_state(),
      extra_signatories: [lessee_key],
    },
  )
}
