// Attack scenarios for the `market` validator.
//
// Each test starts from a transaction that market.test.ak shows is ACCEPTED
// (`buy_tx` or a seller's cancel) and changes one thing an attacker controls.
// Every test here must be REJECTED. The comment above each one states the
// attacker's goal. Attacks that need the Canon validator in the same
// transaction live in market_canon.test.ak.

use canon/fixtures.{
  attacker_policy, key_address, lease, policy, terms, usd_name, usd_policy,
  wallet_input,
} as cf
use canon/logic
use canon/types.{LeaseDatum} as ct
use cardano/address.{Address, Pointer, Script, VerificationKey, from_script}
use cardano/assets.{add, from_lovelace}
use cardano/script_context.{ScriptContext, Withdrawing}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Transaction, placeholder,
}
use market
use market/fixtures.{
  buy_tx, buyer_key, cut, fee_bps, id, listing, listing_input, listing_output,
  listing_ref, listing_ref_2, live_lease, net, pay, position, price, seller_key,
  seller_script, to_buyer, treasury,
}
use market/types.{Buy, Cancel, ListingDatum}

fn buy(d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(
    policy,
    treasury(),
    fee_bps,
    Some(d),
    Buy,
    listing_ref(),
    tx,
  )
}

fn cancel(d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(
    policy,
    treasury(),
    fee_bps,
    Some(d),
    Cancel,
    listing_ref(),
    tx,
  )
}

fn honest() -> ListingDatum {
  listing(price)
}

/// `buy_tx(honest())` with other outputs.
fn buy_paying(outputs: List<Output>) -> Bool {
  buy(honest(), Transaction { ..buy_tx(honest()), outputs })
}

/// `buy_tx(honest())` with other reference inputs (the lease's proof of life).
fn buy_with_lease_proof(refs: List<Input>) -> Bool {
  buy(honest(), Transaction { ..buy_tx(honest()), reference_inputs: refs })
}

/// `buy_tx(honest())` where the listing UTxO holds `value`.
fn buy_listing_holding(value) -> Bool {
  let d = honest()
  let tx = buy_tx(d)
  expect [_, funds] = tx.inputs
  buy(
    d,
    Transaction {
      ..tx,
      inputs: [
        Input {
          output_reference: listing_ref(),
          output: listing_output(d, value),
        },
        funds,
      ],
    },
  )
}

fn seller_out() -> Output {
  pay(key_address(seller_key), from_lovelace(net))
}

fn fee_out() -> Output {
  pay(treasury(), from_lovelace(cut))
}

fn another_lease_id() -> ByteArray {
  logic.lease_id(cf.other_ref())
}

/// The seller's cancel transaction, with the given signatories.
fn cancel_tx(signers: List<ByteArray>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [listing_input(honest())],
    outputs: [Output { ..to_buyer(id()), address: key_address(seller_key) }],
    extra_signatories: signers,
  }
}

// ================================================================== payments

// Pay the seller one lovelace less than the price net of the fee.
test attack_underpay_seller_by_one() fail {
  buy_paying(
    [
      pay(key_address(seller_key), from_lovelace(net - 1)),
      fee_out(),
      to_buyer(id()),
    ],
  )
}

// Pay the treasury one lovelace less than the fee.
test attack_underpay_fee_by_one() fail {
  buy_paying(
    [seller_out(), pay(treasury(), from_lovelace(cut - 1)), to_buyer(id())],
  )
}

// Pay the fee to the seller instead of the treasury (the seller colludes with
// the buyer to dodge the fee: one output with the full price).
test attack_fee_to_the_seller() fail {
  buy_paying(
    [pay(key_address(seller_key), from_lovelace(price)), to_buyer(id())],
  )
}

// Pay the seller at the right key but without the stake part it named (a
// different address: the proceeds would not reach the seller's account).
test attack_pay_seller_at_another_address() fail {
  let d = ListingDatum {
    ..honest(),
    pay_to: key_address(seller_key) |> address.with_delegation_key(seller_key),
  }
  buy(d, buy_tx(honest()))
}

// The fee carries no tag.
test attack_fee_untagged() fail {
  buy_paying(
    [seller_out(), Output { ..fee_out(), datum: NoDatum }, to_buyer(id())],
  )
}

// The tag by hash rather than inline: the validator cannot read it, so it
// cannot tell which listing the output pays for.
test attack_payment_tagged_by_hash() fail {
  buy_paying(
    [
      Output { ..seller_out(), datum: DatumHash(#"00") },
      fee_out(),
      to_buyer(id()),
    ],
  )
}

// The seller's payment is tagged with another listing's reference (it is
// that listing's payment).
test attack_payment_tagged_with_another_listing() fail {
  let raw: Data = listing_ref_2()
  buy_paying(
    [
      Output { ..seller_out(), datum: InlineDatum(raw) },
      fee_out(),
      to_buyer(id()),
    ],
  )
}

// The fee is tagged with another listing's reference.
test attack_fee_tagged_with_another_listing() fail {
  let raw: Data = listing_ref_2()
  buy_paying(
    [
      seller_out(),
      Output { ..fee_out(), datum: InlineDatum(raw) },
      to_buyer(id()),
    ],
  )
}

// Tagged with the lease's own reference: an installment of the lease being
// sold is not a payment for its position.
test attack_payment_tagged_with_the_lease() fail {
  let raw: Data = cf.own_ref()
  buy_paying(
    [
      Output { ..seller_out(), datum: InlineDatum(raw) },
      fee_out(),
      to_buyer(id()),
    ],
  )
}

// Pay a USD-priced listing in the same number of lovelace.
test attack_pay_in_the_wrong_currency() fail {
  let d = ListingDatum {
    ..honest(),
    price_policy: usd_policy,
    price_name: usd_name,
  }
  buy(d, buy_tx(d))
}

// Pay a USD-priced listing in a token of the same name from another policy.
test attack_pay_in_a_counterfeit_token() fail {
  let d = ListingDatum {
    ..honest(),
    price_policy: usd_policy,
    price_name: usd_name,
  }
  buy(
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(
          key_address(seller_key),
          from_lovelace(2_000_000) |> add(attacker_policy, usd_name, net),
        ),
        pay(
          treasury(),
          from_lovelace(2_000_000) |> add(attacker_policy, usd_name, cut),
        ),
        to_buyer(id()),
      ],
    },
  )
}

// ================================================================== lease liveness

// The state token at another script whose hash is not the Canon policy.
test attack_state_token_at_another_script() fail {
  let i = live_lease()
  buy_with_lease_proof(
    [
      Input {
        ..i,
        output: Output { ..i.output, address: from_script(attacker_policy) },
      },
    ],
  )
}

// The lease's lessor token at the Canon address is not its state token.
test attack_liveness_proved_by_the_lessor_token() fail {
  let i = live_lease()
  buy_with_lease_proof(
    [
      Input {
        ..i,
        output: Output {
          ..i.output,
          value: from_lovelace(cf.deposit)
            |> add(policy, logic.lessor_name(id()), 1),
        },
      },
    ],
  )
}

// ================================================================== listing content

// A listing that does not hold the position it advertises (anyone can put any
// datum at the market address): the buyer would pay for nothing.
test attack_listing_without_the_lessor_token() fail {
  buy_listing_holding(from_lovelace(2_000_000))
}

// The listing holds another lease's lessor token (a worthless one) while its
// datum advertises this, live, lease.
test attack_listing_with_another_leases_token() fail {
  buy_listing_holding(position(another_lease_id()))
}

// The datum names another lease (live) than the token the listing holds.
test attack_datum_lease_id_mismatch() fail {
  let other = another_lease_id()
  let d = ListingDatum { ..honest(), lease_id: other }
  let tx = buy_tx(d)
  expect [_, funds] = tx.inputs
  let l = LeaseDatum { ..lease(terms(False), 1), lease_id: other }
  let raw: Data = l
  buy(
    d,
    Transaction {
      ..tx,
      inputs: [
        Input {
          output_reference: listing_ref(),
          output: listing_output(d, position(id())),
        },
        funds,
      ],
      reference_inputs: [
        Input {
          output_reference: cf.own_ref(),
          output: Output {
            address: cf.script_address(),
            value: from_lovelace(cf.deposit)
              |> add(policy, logic.state_name(other), 1),
            datum: InlineDatum(raw),
            reference_script: None,
          },
        },
      ],
    },
  )
}

// A token named like the lessor token, minted by another policy.
test attack_listing_with_a_counterfeit_lessor_token() fail {
  buy_listing_holding(
    from_lovelace(2_000_000)
      |> add(attacker_policy, logic.lessor_name(id()), 1),
  )
}

// Two copies of the lessor token. Canon mints exactly one per lease, so this
// UTxO cannot exist; the test pins the "exactly one" rule.
test attack_listing_with_two_copies_of_the_token() fail {
  buy_listing_holding(
    from_lovelace(2_000_000) |> add(policy, logic.lessor_name(id()), 2),
  )
}

// pay_to with a pointer stake reference (not payable since Conway).
test attack_unpayable_pay_to_pointer() fail {
  let d = ListingDatum {
    ..honest(),
    pay_to: Address {
      payment_credential: VerificationKey(seller_key),
      stake_credential: Some(
        Pointer { slot_number: 1, transaction_index: 0, certificate_index: 0 },
      ),
    },
  }
  buy(d, buy_tx(d))
}

// The validator runs for a listing that is not among the inputs (a malformed
// script context): refused rather than trusting the datum.
test attack_buy_listing_not_spent() fail {
  let tx = buy_tx(honest())
  expect [_, funds] = tx.inputs
  buy(honest(), Transaction { ..tx, inputs: [funds] })
}

// ================================================================== cancel

// Nobody signs.
test attack_cancel_without_signature() fail {
  cancel(honest(), cancel_tx([]))
}

// The buyer of a previous listing, or the lease's lessee, is not the seller.
test attack_cancel_by_the_buyer() fail {
  cancel(honest(), cancel_tx([buyer_key, cf.lessee_key]))
}

// The seller's key appears only in a reference input (a UTxO of theirs read,
// not spent): that is not a signature.
test attack_cancel_with_seller_key_only_in_reference_input() fail {
  cancel(
    honest(),
    Transaction {
      ..cancel_tx([]),
      reference_inputs: [
        wallet_input(cf.other_ref(), seller_key, from_lovelace(5_000_000)),
      ],
    },
  )
}

// The seller's key spends an input but does not sign. (A key input cannot be
// spent without signing on the ledger; the validator relies on the signatory
// list, not on input addresses.)
test attack_cancel_with_seller_input_but_no_signature() fail {
  let tx = cancel_tx([])
  cancel(
    honest(),
    Transaction {
      ..tx,
      inputs: [
        wallet_input(cf.other_ref(), seller_key, from_lovelace(5_000_000)),
        ..tx.inputs
      ],
    },
  )
}

// A script seller: a withdrawal from another script.
test attack_cancel_script_seller_wrong_withdrawal() fail {
  let d = ListingDatum { ..honest(), seller: Script(seller_script) }
  cancel(
    d,
    Transaction {
      ..cancel_tx([]),
      withdrawals: [Pair(Script(attacker_policy), 0)],
    },
  )
}

// A script seller: a key signature with the same 28 bytes as the script hash
// (credential-type confusion).
test attack_cancel_script_seller_by_a_key_with_the_same_hash() fail {
  let d = ListingDatum { ..honest(), seller: Script(seller_script) }
  cancel(d, cancel_tx([seller_script]))
}

// A key seller: a withdrawal from a "script" with the seller key's bytes.
test attack_cancel_key_seller_by_a_withdrawal() fail {
  cancel(
    honest(),
    Transaction { ..cancel_tx([]), withdrawals: [Pair(Script(seller_key), 0)] },
  )
}

// ================================================================== other purposes

// The market only spends: minting, withdrawing or anything else is refused.
test attack_market_for_another_purpose() fail {
  market.market.else(
    policy,
    treasury(),
    fee_bps,
    ScriptContext {
      transaction: buy_tx(honest()),
      redeemer: Buy,
      info: Withdrawing(Script(cf.policy)),
    },
  )
}
