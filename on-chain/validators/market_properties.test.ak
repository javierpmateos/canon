//// Property-based tests of the `market` validator: each one runs on 100
//// generated cases (more with `aiken check --max-success`), and a failing case
//// is shrunk to the smallest counterexample. Unit tests (market.test.ak,
//// market_security.test.ak) pin exact edges; these check the rules hold for
//// every price, fee rate and amount in between.
////
//// Accepted properties must pass for every case; `fail` ones must be rejected
//// for every case.

use aiken/collection/list
use aiken/fuzz
use canon/fixtures.{key_address, policy} as cf
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Transaction, placeholder,
}
use market
use market/fixtures.{
  buy_tx, listing, listing_input, listing_ref, pay, seller_key, to_buyer,
  treasury,
}
use market/logic as ml
use market/types.{Buy, Cancel, ListingDatum}

fn buy_at(bps: Int, d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(policy, treasury(), bps, Some(d), Buy, listing_ref(), tx)
}

/// `buy_tx(d)` paying `to_seller` to `pay_to` and `to_fee` to the treasury
/// (no treasury output when `to_fee` is 0).
fn paying(d: ListingDatum, to_seller: Int, to_fee: Int) -> Transaction {
  let fee_out = if to_fee > 0 {
    [pay(treasury(), from_lovelace(to_fee))]
  } else {
    []
  }
  Transaction {
    ..buy_tx(d),
    outputs: [
      pay(d.pay_to, from_lovelace(to_seller)),
      to_buyer(d.lease_id),
      ..fee_out
    ],
  }
}

/// A price and a fee rate: any price up to 10^15 (a billion ada), any rate
/// from 0 to 100%.
fn price_and_bps() -> Fuzzer<(Int, Int)> {
  fuzz.both(
    fuzz.int_between(1, 1_000_000_000_000_000),
    fuzz.int_between(0, 10_000),
  )
}

/// (price, bps, short) with a rate below 100% and 1 <= short <= the net price.
fn seller_shortfall() -> Fuzzer<(Int, Int, Int)> {
  fuzz.and_then(
    fuzz.both(
      fuzz.int_between(1, 1_000_000_000_000_000),
      fuzz.int_between(0, 9_999),
    ),
    with_short(fn(p, bps) { p - ml.fee(p, bps) }),
  )
}

/// (price, bps, short) with a fee of at least 1 and 1 <= short <= the fee.
fn fee_shortfall() -> Fuzzer<(Int, Int, Int)> {
  fuzz.and_then(
    fuzz.both(
      fuzz.int_between(10_000, 1_000_000_000_000_000),
      fuzz.int_between(1, 10_000),
    ),
    with_short(ml.fee),
  )
}

/// (price, bps, short) with 1 <= short <= the price.
fn total_shortfall() -> Fuzzer<(Int, Int, Int)> {
  fuzz.and_then(price_and_bps(), with_short(fn(p, _bps) { p }))
}

fn with_short(
  max: fn(Int, Int) -> Int,
) -> fn((Int, Int)) -> Fuzzer<(Int, Int, Int)> {
  fn(pb) {
    let (p, bps) = pb
    fuzz.map(fuzz.int_between(1, max(p, bps)), fn(s) { (p, bps, s) })
  }
}

/// Any output reference but the listing's.
fn other_ref() -> Fuzzer<OutputReference> {
  fuzz.such_that(
    fuzz.map2(
      fuzz.bytearray_fixed(32),
      fuzz.int_between(0, 65_535),
      fn(id, ix) { OutputReference { transaction_id: id, output_index: ix } },
    ),
    fn(r) { r != listing_ref() },
  )
}

/// Any 28-byte key hash but the seller's.
fn other_key() -> Fuzzer<ByteArray> {
  fuzz.such_that(fuzz.bytearray_fixed(28), fn(k) { k != seller_key })
}

// ---------------------------------------------------------------- fee

// The fee is the exact floor of price × bps / 10000: never more than the
// price, never negative, and seller + fee is the price.
test prop_fee_is_the_exact_floor_and_parts_add_up((p, bps) via price_and_bps()) {
  let f = ml.fee(p, bps)
  and {
    0 <= f,
    f <= p,
    f * 10_000 <= p * bps,
    p * bps < ( f + 1 ) * 10_000,
    p - f + f == p,
    p - f >= 0,
  }
}

// ---------------------------------------------------------------- buy

// Paying at least the net price to the seller and at least the fee to the
// treasury is accepted, for every price, rate and overpayment.
test prop_buy_accepts_any_payment_at_least_due(
  ((p, bps), (extra_s, extra_f)) via fuzz.both(
    price_and_bps(),
    fuzz.both(fuzz.int_between(0, 1_000_000_000), fuzz.int_between(0, 1_000)),
  ),
) {
  let d = listing(p)
  let f = ml.fee(p, bps)
  let to_fee = if f > 0 {
    f + extra_f
  } else {
    0
  }
  buy_at(bps, d, paying(d, p - f + extra_s, to_fee))
}

// Any shortfall to the seller, from 1 unit up to the whole net price, is
// refused (rates below 100%, so that there is a net price).
test prop_buy_refuses_any_seller_shortfall(
  (p, bps, short) via seller_shortfall(),
) fail {
  let d = listing(p)
  let f = ml.fee(p, bps)
  buy_at(bps, d, paying(d, p - f - short, f))
}

// Any shortfall of the fee, from 1 unit up to the whole fee, is refused.
test prop_buy_refuses_any_fee_shortfall(
  (p, bps, short) via fee_shortfall(),
) fail {
  let d = listing(p)
  let f = ml.fee(p, bps)
  buy_at(bps, d, paying(d, p - f, f - short))
}

// When the proceeds go to the treasury itself, one tagged output of the whole
// price (or more) is accepted at any rate, with no separate fee output...
test prop_treasury_listing_accepts_the_whole_price(
  ((p, bps), extra) via fuzz.both(
    price_and_bps(),
    fuzz.int_between(0, 1_000_000_000),
  ),
) {
  let d = ListingDatum { ..listing(p), pay_to: treasury() }
  buy_at(
    bps,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [pay(treasury(), from_lovelace(p + extra)), to_buyer(d.lease_id)],
    },
  )
}

// ...and any output short of the price is refused, even one that covers the
// net price and the fee.
test prop_treasury_listing_refuses_less_than_the_price(
  (p, bps, short) via total_shortfall(),
) fail {
  let d = ListingDatum { ..listing(p), pay_to: treasury() }
  buy_at(
    bps,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [pay(treasury(), from_lovelace(p - short)), to_buyer(d.lease_id)],
    },
  )
}

// A payment tagged with any other output reference does not count.
test prop_buy_refuses_payment_tagged_with_any_other_ref(
  tag via other_ref(),
) fail {
  let d = listing(1_000_000_000)
  let tx = paying(d, 990_000_000, 10_000_000)
  expect [seller_out, ..rest] = tx.outputs
  let raw: Data = tag
  buy_at(
    100,
    d,
    Transaction {
      ..tx,
      outputs: [Output { ..seller_out, datum: InlineDatum(raw) }, ..rest],
    },
  )
}

// Paying the net price to any other key than pay_to does not count.
test prop_buy_refuses_payment_to_any_other_key(k via other_key()) fail {
  let d = listing(1_000_000_000)
  let tx = paying(d, 990_000_000, 10_000_000)
  expect [seller_out, ..rest] = tx.outputs
  buy_at(
    100,
    d,
    Transaction {
      ..tx,
      outputs: [Output { ..seller_out, address: key_address(k) }, ..rest],
    },
  )
}

// A deployment whose fee rate is outside [0, 100%] never trades, whatever
// the buyer pays (a negative rate would ask more than the price of the seller
// output; one above 100% would pay the seller nothing).
test prop_buy_refuses_any_fee_rate_out_of_range(
  (bps, p) via fuzz.both(
    fuzz.either(
      fuzz.int_between(-1_000_000, -1),
      fuzz.int_between(10_001, 1_000_000),
    ),
    fuzz.int_between(1, 1_000_000_000_000),
  ),
) fail {
  let d = listing(p)
  buy_at(
    bps,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(d.pay_to, from_lovelace(1_000_000_000_000_000)),
        pay(treasury(), from_lovelace(1_000_000_000_000_000)),
        to_buyer(d.lease_id),
      ],
    },
  )
}

// A price in any token of the Canon policy is refused (the buyer could pay
// with the very lessor token it takes), whatever its name and amount.
test prop_buy_refuses_any_price_under_the_canon_policy(
  (name, p) via fuzz.both(
    fuzz.bytearray_between(0, 32),
    fuzz.int_between(1, 1_000),
  ),
) fail {
  let d = ListingDatum { ..listing(p), price_policy: policy, price_name: name }
  buy_at(
    100,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(d.pay_to, from_lovelace(2_000_000) |> add(policy, name, p)),
        pay(treasury(), from_lovelace(2_000_000) |> add(policy, name, p)),
        to_buyer(d.lease_id),
      ],
    },
  )
}

// ---------------------------------------------------------------- cancel

// Only the seller's key cancels: any set of other signers is refused.
test prop_cancel_refuses_any_other_signers(
  signers via fuzz.list_between(other_key(), 0, 5),
) fail {
  let d = listing(1_000_000_000)
  market.market.spend(
    policy,
    treasury(),
    100,
    Some(d),
    Cancel,
    listing_ref(),
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      extra_signatories: signers,
    },
  )
}

// The seller's signature among any others cancels.
test prop_cancel_accepts_the_seller_among_others(
  (before, after) via fuzz.both(
    fuzz.list_at_most(fuzz.bytearray_fixed(28), 3),
    fuzz.list_at_most(fuzz.bytearray_fixed(28), 3),
  ),
) {
  let d = listing(1_000_000_000)
  market.market.spend(
    policy,
    treasury(),
    100,
    Some(d),
    Cancel,
    listing_ref(),
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      extra_signatories: list.concat(before, [seller_key, ..after]),
    },
  )
}
