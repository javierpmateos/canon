// The market and the Canon validator in the same transaction.
//
// Canon counts the lessor token in any input outside the Canon script as the
// lessor's presence (R6), and a listing input is outside it. So whoever spends
// a listing may act as that lease's lessor in the same transaction: Canon alone
// would accept it. These tests run BOTH validators on one transaction and show
// that the market is what makes this safe: a listing can only be spent by
// paying for it or by its seller, and its token gives no authority over any
// other lease. Tags keep a listing payment and a Canon installment apart.

use aiken/interval
use canon
use canon/fixtures.{
  ada_payment, key_address, lease, lease_input, lease_output, other_ref, own_ref,
  policy, script_address, settings_name, settings_policy, terms, thief_key,
} as cf
use canon/logic
use canon/types.{DeclareDefault, LeaseAction, LeaseDatum, Pay, SetPayout} as ct
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use market
use market/fixtures.{
  buyer_funds, buyer_key, cut, fee_bps, id, listing, listing_input, listing_ref,
  net, pay, price, seller_key, to_buyer, treasury,
}
use market/logic as ml
use market/types.{Buy, Cancel, ListingDatum, MarketAction}

fn canon_spend(d: LeaseDatum, action: LeaseAction, tx: Transaction) -> Bool {
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(d),
    action,
    own_ref(),
    tx,
  )
}

fn market_spend(d: ListingDatum, action: MarketAction, tx: Transaction) -> Bool {
  market.market.spend(
    policy,
    treasury(),
    fee_bps,
    Some(d),
    action,
    listing_ref(),
    tx,
  )
}

/// The open fixture lease, one installment paid.
fn open() -> LeaseDatum {
  lease(terms(False), 1)
}

fn set_payout(to: ByteArray) -> LeaseAction {
  SetPayout { payout: key_address(to) }
}

/// Spends the lease (SetPayout to `to`) and the listing; `paying` are the
/// market payments.
fn takeover_tx(to: ByteArray, paying: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [lease_input(open()), listing_input(listing(price)), buyer_funds()],
    outputs: [
      lease_output(LeaseDatum { ..open(), payout: key_address(to) }),
      ..paying
    ],
  }
}

fn honest_payments() -> List<Output> {
  [
    pay(key_address(seller_key), from_lovelace(net)),
    pay(treasury(), from_lovelace(cut)),
    to_buyer(id()),
  ]
}

// Lease Y: another open lease, at another reference, with its own state token.
fn lease_y() -> LeaseDatum {
  LeaseDatum { ..open(), lease_id: logic.lease_id(other_ref()) }
}

fn lease_y_input() -> Input {
  let raw: Data = lease_y()
  Input {
    output_reference: other_ref(),
    output: Output {
      address: script_address(),
      value: from_lovelace(cf.deposit)
        |> add(policy, logic.state_name(lease_y().lease_id), 1),
      datum: InlineDatum(raw),
      reference_script: None,
    },
  }
}

// ================================================================== honest

// The off-chain `buy`: pay the seller and the fee, take the lessor token and
// redirect the lease's payout to the buyer, atomically. Both validators accept.
test atomic_purchase_accepted_by_both_validators() {
  let tx = takeover_tx(buyer_key, honest_payments())
  and {
    market_spend(listing(price), Buy, tx),
    canon_spend(open(), set_payout(buyer_key), tx),
  }
}

// The seller who cancels a listing is the lessor again, in the same
// transaction (e.g. to redirect the payout before selling elsewhere).
test seller_cancels_and_acts_as_lessor() {
  let tx = Transaction {
    ..takeover_tx(seller_key, [to_buyer(id())]),
    extra_signatories: [seller_key],
  }
  and {
    market_spend(listing(price), Cancel, tx),
    canon_spend(open(), set_payout(seller_key), tx),
  }
}

// The buyer may exercise a lessor right that keeps the lease open in the
// purchase transaction: here it declares a default on the overdue lease
// (installment 2 was due at 2_000, grace 500). Only closing the lease
// alongside (burning its state token) is refused, by the market.
test buy_and_declare_default_in_one_tx() {
  let tx = Transaction {
    ..takeover_tx(buyer_key, honest_payments()),
    outputs: [
      lease_output(LeaseDatum { ..open(), default_declared_at: Some(3_000) }),
      ..honest_payments()
    ],
    validity_range: interval.between(2_600, 3_000),
  }
  and {
    market_spend(listing(price), Buy, tx),
    canon_spend(open(), DeclareDefault, tx),
  }
}

// Canon on its own accepts a thief's SetPayout when the listing is spent: the
// market validator is the only guard of a listed position (next two tests).
test canon_alone_counts_a_spent_listing_as_the_lessor() {
  canon_spend(
    open(),
    set_payout(thief_key),
    takeover_tx(thief_key, [to_buyer(id())]),
  )
}

// ================================================================== attacks

// Take over the lease's payout through the listing without paying: the
// market refuses the Buy.
test attack_takeover_through_an_unpaid_listing() fail {
  let tx = takeover_tx(thief_key, [to_buyer(id())])
  expect canon_spend(open(), set_payout(thief_key), tx)
  market_spend(listing(price), Buy, tx)
}

// The same, spending the listing with Cancel signed by the thief.
test attack_takeover_through_an_unauthorised_cancel() fail {
  let tx = Transaction {
    ..takeover_tx(thief_key, [to_buyer(id())]),
    extra_signatories: [thief_key],
  }
  expect canon_spend(open(), set_payout(thief_key), tx)
  market_spend(listing(price), Cancel, tx)
}

// Read the listing as a reference input instead of spending it (no market
// validator runs): a token that is only looked at authorises nobody.
test attack_listing_as_reference_input_is_not_the_lessor() fail {
  let tx = takeover_tx(thief_key, [])
  expect [lease_in, listing_in, funds] = tx.inputs
  canon_spend(
    open(),
    set_payout(thief_key),
    Transaction {
      ..tx,
      inputs: [lease_in, funds],
      reference_inputs: [listing_in],
    },
  )
}

// Buy the position of lease X, honestly, and use the listing input to act as
// the lessor of another lease Y: X's token is X's only.
test attack_buyer_acts_as_lessor_of_another_lease() fail {
  let y = lease_y()
  let tx = Transaction {
    ..placeholder,
    inputs: [lease_y_input(), listing_input(listing(price)), buyer_funds()],
    reference_inputs: [lease_input(open())],
    outputs: [
      Output {
        ..lease_y_input().output,
        datum: InlineDatum(
          {
            let raw: Data = LeaseDatum { ..y, payout: key_address(buyer_key) }
            raw
          },
        ),
      },
      ..honest_payments()
    ],
  }
  expect market_spend(listing(price), Buy, tx)
  canon.canon.spend(
    settings_policy,
    settings_name,
    Some(y),
    set_payout(buyer_key),
    other_ref(),
    tx,
  )
}

// A price whose net equals one installment (100 ada), so an installment to
// the lessor and the seller's proceeds are the same amount at the same address.
fn installment_priced() -> ListingDatum {
  listing(101_010_101)
}

/// Pays installment 1 of the lease (paid 0 -> 1) and spends the listing.
fn pay_and_buy_tx(payments: List<Output>) -> Transaction {
  let d = lease(terms(False), 0)
  Transaction {
    ..placeholder,
    inputs: [lease_input(d), listing_input(installment_priced()), buyer_funds()],
    outputs: [lease_output(LeaseDatum { ..d, paid: 1 }), ..payments],
  }
}

test installment_priced_listing_nets_one_installment() {
  let d = installment_priced()
  d.price - ml.fee(d.price, fee_bps) == 100_000_000
}

// Pay the lease's installment and count that same output as the payment for
// the lessor's listing (seller = lessor, same amount): the buyer gets the
// position for the fee alone. Canon accepts the installment; the market does
// not accept it as a sale.
test attack_installment_reused_as_listing_payment() fail {
  let fee = ml.fee(installment_priced().price, fee_bps)
  let tx = pay_and_buy_tx(
    [
      ada_payment(100_000_000),
      pay(treasury(), from_lovelace(fee)),
      to_buyer(id()),
    ],
  )
  expect canon_spend(lease(terms(False), 0), Pay, tx)
  market_spend(installment_priced(), Buy, tx)
}

// The reverse: pay for the listing and count the seller's proceeds as the
// lease's installment, so the lessee skips a payment. The market accepts the
// sale; Canon does not accept it as an installment.
test attack_listing_payment_reused_as_installment() fail {
  let fee = ml.fee(installment_priced().price, fee_bps)
  let tx = pay_and_buy_tx(
    [
      pay(key_address(seller_key), from_lovelace(100_000_000)),
      pay(treasury(), from_lovelace(fee)),
      to_buyer(id()),
    ],
  )
  expect market_spend(installment_priced(), Buy, tx)
  canon_spend(lease(terms(False), 0), Pay, tx)
}

// With both an installment and the proceeds (two outputs, each tagged for
// its own purpose) both validators accept: the tags are what keep them apart.
test installment_and_listing_paid_separately() {
  let fee = ml.fee(installment_priced().price, fee_bps)
  let tx = pay_and_buy_tx(
    [
      ada_payment(100_000_000),
      pay(key_address(seller_key), from_lovelace(100_000_000)),
      pay(treasury(), from_lovelace(fee)),
      to_buyer(id()),
    ],
  )
  and {
    market_spend(installment_priced(), Buy, tx),
    canon_spend(lease(terms(False), 0), Pay, tx),
  }
}
