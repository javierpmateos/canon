// Security scenarios for the gift-card validators gated by the contracts-library
// Settings protocol (cardano-init 0.6 `--contracts-library` template).
//
// Method (adapted from an EVM bug-bounty framework, Phase 3 "targeted
// scenarios", to the eUTxO model): each test states a HYPOTHESIS about how an
// attacker or a careless wallet could break the contract, and the IMPACT if it
// worked. `attack_*` tests must be REJECTED by the contract; `finding_*` tests
// document behaviour the contract ACCEPTS that users or off-chain code must
// handle (see SECURITY.md).

use cardano/address
use cardano/assets.{add, from_asset, from_lovelace, zero}
use cardano/script_context.{ScriptContext, Spending, Withdrawing}
use cardano/transaction.{
  InlineDatum, Input, Output, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum}
use giftcard.{Burn, Mint}
use helpers.{
  mock_input, mock_output_reference, mock_settings_input, test_policy_id,
  test_settings_policy, test_settings_token_name, test_token_name,
  with_settings,
}
use protocol_settings.{ProtocolSettings}

const attacker_policy =
  #"22222222222222222222222222222222222222222222222222222222"

fn burn_card() {
  from_asset(test_policy_id, test_token_name, -1)
}

fn run_redeem(tx: Transaction) -> Bool {
  giftcard.redeem.spend(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    None,
    "",
    mock_output_reference(0),
    tx,
  )
}

fn run_mint(rdmr, tx: Transaction) -> Bool {
  giftcard.gift_card.mint(
    test_token_name,
    mock_output_reference(0),
    rdmr,
    test_policy_id,
    tx,
  )
}

/// A Settings-looking reference input: the right token NAME under `policy`.
fn settings_like(policy: ByteArray, paused: Bool, index: Int) -> Input {
  let current: Data = ProtocolSettings { pause_protocol: paused }
  Input {
    output_reference: mock_output_reference(index),
    output: Output {
      address: address.from_script(policy),
      value: from_lovelace(2_000_000)
        |> add(policy, test_settings_token_name, 1),
      datum: InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
      reference_script: None,
    },
  }
}

// ------------------------------------------------------------------ mint policy

// HYPOTHESIS: mint the real card plus a second token under the same policy.
// IMPACT: two "unique" gift cards for one locked gift.
test attack_mint_extra_token_same_policy() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(0))],
      mint: from_asset(test_policy_id, test_token_name, 1)
        |> add(test_policy_id, "second card", 1),
    }
  run_mint(Mint, tx)
}

test attack_mint_wrong_name() {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(0))],
      mint: from_asset(test_policy_id, "fake", 1),
    }
  !run_mint(Mint, tx)
}

// HYPOTHESIS: use the Burn redeemer to mint, skipping the one-shot UTxO check.
test attack_burn_redeemer_used_to_mint() {
  let tx =
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, 1),
    }
  !run_mint(Burn, tx)
}

test attack_mint_redeemer_with_negative_amount() {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(0))],
      mint: from_asset(test_policy_id, test_token_name, -1),
    }
  !run_mint(Mint, tx)
}

test attack_burn_two() {
  !run_mint(
    Burn,
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, -2),
    },
  )
}

test attack_burn_wrong_name() {
  !run_mint(
    Burn,
    Transaction { ..placeholder, mint: from_asset(test_policy_id, "fake", -1) },
  )
}

test attack_mint_nothing() fail {
  run_mint(
    Mint,
    Transaction {
      ..placeholder,
      inputs: [mock_input(mock_output_reference(0))],
      mint: zero,
    },
  )
}

test attack_gift_card_other_purpose() fail {
  giftcard.gift_card.else(
    test_token_name,
    mock_output_reference(0),
    ScriptContext {
      transaction: placeholder,
      redeemer: Mint,
      info: Withdrawing(address.Script(test_policy_id)),
    },
  )
}

// ------------------------------------------------------------------ redeem: token checks

// HYPOTHESIS: take the gift without burning the card. IMPACT: theft.
test attack_redeem_without_burn() fail {
  run_redeem(placeholder |> with_settings(False))
}

test attack_redeem_with_mint_instead_of_burn() {
  !run_redeem(
    Transaction {
      ..placeholder,
      mint: from_asset(test_policy_id, test_token_name, 1),
    }
      |> with_settings(False),
  )
}

// HYPOTHESIS: burn a look-alike token (same NAME) under a policy the attacker
// controls. IMPACT: theft of the gift without the real card.
test attack_redeem_with_lookalike_policy() fail {
  run_redeem(
    Transaction {
      ..placeholder,
      mint: from_asset(attacker_policy, test_token_name, -1),
    }
      |> with_settings(False),
  )
}

test attack_redeem_burn_wrong_name_same_policy() {
  !run_redeem(
    Transaction { ..placeholder, mint: from_asset(test_policy_id, "fake", -1) }
      |> with_settings(False),
  )
}

test attack_redeem_burn_extra_token() fail {
  run_redeem(
    Transaction {
      ..placeholder,
      mint: burn_card() |> add(test_policy_id, "other", -1),
    }
      |> with_settings(False),
  )
}

test attack_redeem_other_purpose() fail {
  giftcard.redeem.else(
    test_token_name,
    test_policy_id,
    test_settings_policy,
    test_settings_token_name,
    ScriptContext {
      transaction: placeholder,
      redeemer: "",
      info: Spending { output: mock_output_reference(0), datum: None },
    },
  )
}

// ------------------------------------------------------------------ redeem: Settings checks

// HYPOTHESIS: the real protocol is paused; bring a FAKE settings UTxO (right
// token name, attacker's policy, pause = False) as the only reference input.
// IMPACT: bypass the pause (e.g. during an incident).
test attack_redeem_with_fake_settings_policy() fail {
  run_redeem(
    Transaction {
      ..placeholder,
      mint: burn_card(),
      reference_inputs: [settings_like(attacker_policy, False, 7)],
    },
  )
}

// HYPOTHESIS: bring BOTH the real paused settings and a fake live one, fake
// first, hoping the validator reads the first match.
test attack_redeem_fake_settings_before_real_paused() fail {
  run_redeem(
    Transaction {
      ..placeholder,
      mint: burn_card(),
      reference_inputs: [
        settings_like(attacker_policy, False, 7),
        mock_settings_input(True),
      ],
    },
  )
}

// HYPOTHESIS: put the live settings in `inputs` (spent) instead of
// `reference_inputs`. The validator must read reference inputs only.
test attack_redeem_settings_as_spent_input_only() fail {
  run_redeem(
    Transaction {
      ..placeholder,
      mint: burn_card(),
      inputs: [mock_settings_input(False)],
    },
  )
}

// HYPOTHESIS: a settings UTxO whose datum is not ProtocolSettings (e.g. an
// arbitrary integer) is read as "not paused".
test attack_redeem_malformed_settings_datum() fail {
  let bad =
    Input {
      ..mock_settings_input(False),
      output: Output {
        ..mock_settings_input(False).output,
        datum: InlineDatum(
          SettingsDatum { current: 42, next: None, next_apply: None },
        ),
      },
    }
  run_redeem(
    Transaction { ..placeholder, mint: burn_card(), reference_inputs: [bad] },
  )
}

// HYPOTHESIS: the settings NFT under the right policy but with a DIFFERENT
// token name (a second NFT of the same policy) is accepted as the settings.
test attack_redeem_settings_wrong_token_name() fail {
  let wrong =
    Input {
      ..mock_settings_input(False),
      output: Output {
        ..mock_settings_input(False).output,
        value: from_lovelace(2_000_000) |> add(test_settings_policy, "other", 1),
      },
    }
  run_redeem(
    Transaction { ..placeholder, mint: burn_card(), reference_inputs: [wrong] },
  )
}

// ------------------------------------------------------------------ findings

// FINDING-1 (design, permanent loss): the policy accepts a Burn even when the
// gift UTxO is NOT spent. The policy is one-shot, so the token can never be
// minted again, and `redeem` requires burning it: the gift is locked forever.
// The pause does not help: Burn does not read the Settings.
test finding_burn_without_redeem_is_accepted() {
  run_mint(Burn, Transaction { ..placeholder, inputs: [], mint: burn_card() })
}

test finding_burn_accepted_while_protocol_paused() {
  run_mint(
    Burn,
    Transaction { ..placeholder, mint: burn_card() } |> with_settings(True),
  )
}

// FINDING-2 (design + off-chain, permanent loss): every UTxO at the redeem
// address is unlocked by the same single burn. Spending them all together
// works; a redeem that spends only ONE is also accepted, and after the burn the
// rest can never be spent. The template's `redeemGiftCard` spends one UTxO.
test finding_one_burn_unlocks_every_utxo_at_the_address() {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        mock_input(mock_output_reference(0)),
        mock_input(mock_output_reference(1)),
      ],
      mint: burn_card(),
    }
      |> with_settings(False)
  and {
    run_redeem(tx),
    giftcard.redeem.spend(
      test_token_name,
      test_policy_id,
      test_settings_policy,
      test_settings_token_name,
      None,
      "",
      mock_output_reference(1),
      tx,
    ),
  }
}

// FINDING-3 (design, by intent): a PENDING pause (proposed, not applied) does
// not stop redemptions: only `current` is read. Operators must remember that a
// pause takes effect only after `apply` (about 3 minutes later with the
// template's defaults).
test finding_pending_pause_does_not_block_redeem() {
  let pending: Data = ProtocolSettings { pause_protocol: True }
  let current: Data = ProtocolSettings { pause_protocol: False }
  let settings =
    Input {
      ..mock_settings_input(False),
      output: Output {
        ..mock_settings_input(False).output,
        datum: InlineDatum(
          SettingsDatum {
            current,
            next: Some(pending),
            next_apply: Some(1_000_000),
          },
        ),
      },
    }
  run_redeem(
    Transaction {
      ..placeholder,
      mint: burn_card(),
      reference_inputs: [settings],
    },
  )
}
