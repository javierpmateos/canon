// A lessor token of lease X locked inside the UTxO of another lease Y.
//
// Origination only forbids a lease's OWN lessor token inside it. A lease UTxO
// is spendable by anyone through Pay, and `lessor_present` accepts the lessor
// token in ANY input. So once lessor-X sits inside lease Y, anyone who pays an
// installment of Y could, in the same transaction, act as X's lessor
// (found after R5; both tests passed, i.e. the attack worked, before the fix).

use canon
use canon/fixtures.{
  deposit, key_address, lease, lease_input, lease_output, lessee_key, lessor_key,
  other_ref, policy, script_address, settings_input, settings_name,
  settings_policy, terms, thief_key, wallet_input,
}
use canon/logic
use canon/types.{LeaseDatum, Originate, SetPayout}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}

fn seed_y() -> OutputReference {
  OutputReference {
    transaction_id: #"ab00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn id_y() -> ByteArray {
  logic.lease_id(seed_y())
}

fn lease_y(paid: Int) -> LeaseDatum {
  LeaseDatum { ..lease(terms(False), paid), lease_id: id_y() }
}

// Lease Y's UTxO, carrying lessor token X next to its own state token.
fn lease_y_output(d: LeaseDatum) -> Output {
  let raw: Data = d
  Output {
    address: script_address(),
    value: from_lovelace(deposit)
      |> add(policy, logic.state_name(id_y()), 1)
      |> add(policy, logic.lessor_name(fixtures.id()), 1),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

// 1. Originating Y with lessor token X inside it is refused.
test attack_originate_with_another_leases_lessor_token() fail {
  let lessor_x_holder = wallet_input(
    OutputReference {
      transaction_id: #"ac00000000000000000000000000000000000000000000000000000000000000",
      output_index: 0,
    },
    lessee_key,
    from_lovelace(2_000_000)
      |> add(policy, logic.lessor_name(fixtures.id()), 1),
  )
  let tx = Transaction {
    ..placeholder,
    inputs: [
      wallet_input(seed_y(), lessee_key, from_lovelace(500_000_000)),
      lessor_x_holder,
    ],
    reference_inputs: [settings_input(False, 1_000)],
    outputs: [
      lease_y_output(lease_y(0)),
      Output {
        address: key_address(lessor_key),
        value: from_lovelace(2_000_000)
          |> add(policy, logic.lessor_name(id_y()), 1),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    mint: from_asset(policy, logic.lessor_name(id_y()), 1)
      |> add(policy, logic.state_name(id_y()), 1),
    extra_signatories: [lessee_key, lessor_key],
  }
  canon.canon.mint(
    settings_policy,
    settings_name,
    Originate { seed: seed_y() },
    policy,
    tx,
  )
}

// 2. Even if such a lease existed (e.g. one originated under the previous
//    validator), a third party paying Y cannot act as X's lessor: a token
//    inside a Canon script input does not count as the lessor's presence.
test attack_lessor_token_inside_a_lease_authorises_nobody() fail {
  let x = lease(terms(False), 1)
  let y = lease_y(0)
  let y_input = Input {
    output_reference: other_ref(),
    output: lease_y_output(y),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_input(x), y_input],
    outputs: [
      lease_output(LeaseDatum { ..x, payout: key_address(thief_key) }),
      lease_y_output(LeaseDatum { ..y, paid: 1 }),
      fixtures.payment(
        key_address(lessor_key),
        from_lovelace(100_000_000),
        other_ref(),
      ),
    ],
  }
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(x),
    SetPayout { payout: key_address(thief_key) },
    fixtures.own_ref(),
    tx,
  )
}
