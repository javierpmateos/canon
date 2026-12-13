// Behaviour of the `market` validator on the paths a real listing goes through.
// Attack scenarios live in market_security.test.ak; composition with the
// Canon validator in market_canon.test.ak.
//
// Fixture listing (market/fixtures): the lessor position of the Canon fixture
// lease for 1_000 ada, fee 100 bps (10 ada to the treasury, 990 to the seller).

use aiken/collection/list
use canon/fixtures.{
  key_address, lease, lease_output, policy, terms, thief_key, usd_name,
  usd_policy,
} as cf
use canon/types.{LeaseDatum} as ct
use cardano/address.{Script}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{Output, Transaction, placeholder}
use market
use market/fixtures.{
  buy_tx, buyer_key, cut, fee_bps, listing, listing_input, listing_ref,
  live_lease, net, pay, price, seller_key, seller_script, to_buyer, treasury,
}
use market/logic as ml
use market/types.{Buy, Cancel, ListingDatum}

fn buy(d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(
    canon_policy(),
    treasury(),
    fee_bps,
    Some(d),
    Buy,
    listing_ref(),
    tx,
  )
}

fn buy_at(bps: Int, d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(
    canon_policy(),
    treasury(),
    bps,
    Some(d),
    Buy,
    listing_ref(),
    tx,
  )
}

fn cancel(d: ListingDatum, tx: Transaction) -> Bool {
  market.market.spend(
    canon_policy(),
    treasury(),
    fee_bps,
    Some(d),
    Cancel,
    listing_ref(),
    tx,
  )
}

fn canon_policy() -> ByteArray {
  policy
}

// ------------------------------------------------------------------ fee

test fee_is_basis_points_of_the_price() {
  and {
    ml.fee(price, fee_bps) == cut,
    price - ml.fee(price, fee_bps) == net,
    ml.fee(price, 0) == 0,
    ml.fee(price, 10_000) == price,
  }
}

// Rounded down: the seller keeps the remainder.
test fee_rounds_down() {
  and {
    ml.fee(99, 100) == 0,
    ml.fee(100, 100) == 1,
    ml.fee(199, 100) == 1,
  }
}

// ------------------------------------------------------------------ buy

// The seller receives the price net of the fee, the treasury the fee, the
// buyer takes the lessor token; the lease is read as a reference input.
test buy_pays_seller_net_and_treasury_fee() {
  buy(listing(price), buy_tx(listing(price)))
}

// Paying more than asked (to either party) is the buyer's business.
test buy_overpaying_is_accepted() {
  let d = listing(price)
  buy(
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(d.pay_to, from_lovelace(net + 5)),
        pay(treasury(), from_lovelace(cut + 5)),
        to_buyer(d.lease_id),
      ],
    },
  )
}

// A price so small that the fee rounds to 0: no treasury output is needed.
test buy_tiny_price_fee_rounds_to_zero() {
  let d = listing(99)
  let tx = buy_tx(d)
  and {
    ml.fee(99, fee_bps) == 0,
    list.length(tx.outputs) == 2,
    buy(d, tx),
  }
}

// A deployment without fee: the seller receives the full price, and nothing
// is owed to the treasury.
test buy_with_zero_fee_bps() {
  let d = listing(price)
  buy_at(
    0,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [pay(d.pay_to, from_lovelace(price)), to_buyer(d.lease_id)],
    },
  )
}

// The edges of the fee rate: 100% is a valid (if odd) deployment, the whole
// price goes to the treasury. Added after mutation testing showed no test
// pinned `fee_bps <= 10_000` against `< 10_000`.
test buy_at_a_fee_rate_of_100_percent() {
  let d = listing(price)
  buy_at(
    10_000,
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(d.pay_to, from_lovelace(2_000_000)),
        pay(treasury(), from_lovelace(price)),
        to_buyer(d.lease_id),
      ],
    },
  )
}

// The smallest price, 1 unit (fee 0). Added after mutation testing showed no
// test pinned `price > 0` against `price > 1`.
test buy_at_a_price_of_one() {
  let d = listing(1)
  buy(d, buy_tx(d))
}

// A price in a native token (e.g. a USD stablecoin): both payments are in it.
test buy_priced_in_a_native_token() {
  let d = ListingDatum {
    ..listing(price),
    price_policy: usd_policy,
    price_name: usd_name,
  }
  buy(
    d,
    Transaction {
      ..buy_tx(d),
      outputs: [
        pay(
          d.pay_to,
          from_lovelace(2_000_000) |> add(usd_policy, usd_name, net),
        ),
        pay(
          treasury(),
          from_lovelace(2_000_000) |> add(usd_policy, usd_name, cut),
        ),
        to_buyer(d.lease_id),
      ],
    },
  )
}

// The lease spent in the same transaction (the buyer's SetPayout) also shows
// it is live. market_canon.test.ak runs the Canon validator on this shape.
test buy_with_the_lease_spent_in_the_same_tx() {
  let d = listing(price)
  let tx = buy_tx(d)
  let l = lease(terms(False), 1)
  buy(
    d,
    Transaction {
      ..tx,
      inputs: [live_lease(), ..tx.inputs],
      reference_inputs: [],
      outputs: [
        lease_output(LeaseDatum { ..l, payout: key_address(buyer_key) }),
        ..tx.outputs
      ],
    },
  )
}

// The seller may name any payable address for the proceeds (e.g. a script
// with a stake part).
test buy_pays_to_a_script_address() {
  let d = ListingDatum {
    ..listing(price),
    pay_to: address.from_script(seller_script)
      |> address.with_delegation_key(seller_key),
  }
  buy(d, buy_tx(d))
}

// ------------------------------------------------------------------ cancel

test cancel_by_the_seller_key() {
  let d = listing(price)
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      outputs: [
        Output { ..to_buyer(d.lease_id), address: key_address(seller_key) },
      ],
      extra_signatories: [seller_key],
    },
  )
}

// A script seller (a fund's multisig, a DAO) authorises through withdraw-0.
test cancel_by_a_script_seller_with_withdraw_zero() {
  let d = ListingDatum { ..listing(price), seller: Script(seller_script) }
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      withdrawals: [Pair(Script(seller_script), 0)],
    },
  )
}

// Cancel does not care what the listing holds: a seller can always recover a
// malformed listing (wrong token, price 0) as long as its datum parses.
test cancel_recovers_a_malformed_listing() {
  let d = ListingDatum { ..listing(0), lease_id: #"00" }
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      extra_signatories: [seller_key, thief_key],
    },
  )
}
