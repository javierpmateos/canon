//// Independent audit of the Canon Market (validators/market.ak).
////
//// The audit found M1-M7 (SECURITY.md, "Canon Market"). M1-M5 are fixed:
//// their `attack_m*` tests showed the exploit succeeding before the fix and
//// must now be refused. M6 and M7 are accepted (`accepted_m*`). `audit_*`
//// tests confirm behaviour that was already correct: plain ones must be
//// accepted, `fail` ones must be refused.
//// Fixtures for the market are inline here on purpose.

use aiken/interval
use canon
use canon/fixtures.{
  burn_state, deposit, id, key_address, lease, lease_input, lease_output,
  lessee_key, lessor_key, policy, script_address, settings_name, settings_policy,
  terms, thief_key, usd_name, usd_policy, wallet_input,
}
use canon/logic
use canon/types.{LeaseDatum, SetPayout, Terminate}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use market
use market/logic as ml
use market/types.{Buy, Cancel, ListingDatum} as mt

// ---------------------------------------------------------------------------
// Inline fixtures
// ---------------------------------------------------------------------------

const market_hash = #"3a3a0000000000000000000000000000000000000000000000000010"

const treasury_key = #"7e7e0000000000000000000000000000000000000000000000000011"

const buyer_key = #"b0b00000000000000000000000000000000000000000000000000012"

const seller_script =
  #"5c5c0000000000000000000000000000000000000000000000000013"

const fee_bps = 100

const price = 100_000_000

fn treasury() -> Address {
  key_address(treasury_key)
}

fn market_address() -> Address {
  address.from_script(market_hash)
}

fn listing_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn listing_ref_2() -> OutputReference {
  OutputReference {
    transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
    output_index: 1,
  }
}

fn buyer_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"ef00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

/// The seller (the current lessor) lists lease `id()` for 100 ada, paid to
/// its own key.
fn listing() -> ListingDatum {
  ListingDatum {
    seller: VerificationKey(lessor_key),
    lease_id: id(),
    pay_to: key_address(lessor_key),
    price_policy: "",
    price_name: "",
    price,
  }
}

fn lessor_token(lease_id: ByteArray) -> Assets {
  from_asset(policy, logic.lessor_name(lease_id), 1)
}

fn listing_value(lease_id: ByteArray) -> Assets {
  from_lovelace(2_000_000) |> assets.merge(lessor_token(lease_id))
}

fn listing_input_at(
  ref: OutputReference,
  addr: Address,
  value: Assets,
  d: ListingDatum,
) -> Input {
  let raw: Data = d
  Input {
    output_reference: ref,
    output: Output {
      address: addr,
      value,
      datum: InlineDatum(raw),
      reference_script: None,
    },
  }
}

fn listing_input(d: ListingDatum) -> Input {
  listing_input_at(
    listing_ref(),
    market_address(),
    listing_value(d.lease_id),
    d,
  )
}

fn tagged(to: Address, value: Assets, tag: OutputReference) -> Output {
  fixtures.payment(to, value, tag)
}

fn to_buyer(value: Assets) -> Output {
  Output {
    address: key_address(buyer_key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

fn buyer_wallet() -> Input {
  wallet_input(buyer_ref(), buyer_key, from_lovelace(500_000_000))
}

/// A well-formed Buy: lease referenced, seller paid 99 ada, treasury 1 ada,
/// both tagged with the listing's reference; the token goes to the buyer.
fn buy_tx(d: ListingDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [listing_input(d), buyer_wallet()],
    reference_inputs: [lease_input(lease(terms(False), 1))],
    outputs: [
      tagged(d.pay_to, from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
      to_buyer(listing_value(d.lease_id)),
    ],
    extra_signatories: [buyer_key],
  }
}

fn buy(d: ListingDatum, ref: OutputReference, tx: Transaction) -> Bool {
  market.market.spend(policy, treasury(), fee_bps, Some(d), Buy, ref, tx)
}

fn buy_with(
  treasury_addr: Address,
  bps: Int,
  d: ListingDatum,
  tx: Transaction,
) -> Bool {
  market.market.spend(
    policy,
    treasury_addr,
    bps,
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

// A second lease, B, with its own id.
fn seed_b() -> OutputReference {
  OutputReference {
    transaction_id: #"ab00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn id_b() -> ByteArray {
  logic.lease_id(seed_b())
}

fn ref_b() -> OutputReference {
  OutputReference {
    transaction_id: #"bc00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

fn lease_b(paid: Int) -> LeaseDatum {
  LeaseDatum { ..lease(terms(False), paid), lease_id: id_b() }
}

fn lease_b_output(d: LeaseDatum) -> Output {
  let raw: Data = d
  Output {
    address: script_address(),
    value: from_lovelace(deposit) |> add(policy, logic.state_name(id_b()), 1),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

fn lease_b_input(d: LeaseDatum) -> Input {
  Input { output_reference: ref_b(), output: lease_b_output(d) }
}

fn canon_spend(
  d: LeaseDatum,
  action: types.LeaseAction,
  ref: OutputReference,
  tx: Transaction,
) -> Bool {
  canon.canon.spend(settings_policy, settings_name, Some(d), action, ref, tx)
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

test audit_buy_control() {
  buy(listing(), listing_ref(), buy_tx(listing()))
}

test audit_cancel_by_seller() {
  cancel(
    listing(),
    Transaction {
      ..placeholder,
      inputs: [listing_input(listing())],
      extra_signatories: [lessor_key],
    },
  )
}

test audit_cancel_by_script_seller_withdraw_zero() {
  let d = ListingDatum { ..listing(), seller: Script(seller_script) }
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      withdrawals: [Pair(Script(seller_script), 0)],
    },
  )
}

// The purchased right, used atomically: Buy + SetPayout to the buyer.
test audit_buy_and_set_payout_to_buyer_is_accepted() {
  let l = lease(terms(False), 1)
  let new_lease = LeaseDatum { ..l, payout: key_address(buyer_key) }
  let tx = Transaction {
    ..buy_tx(listing()),
    reference_inputs: [],
    inputs: [listing_input(listing()), buyer_wallet(), lease_input(l)],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
      to_buyer(listing_value(id())),
      lease_output(new_lease),
    ],
  }
  and {
    buy(listing(), listing_ref(), tx),
    canon_spend(
      l,
      SetPayout { payout: key_address(buyer_key) },
      fixtures.own_ref(),
      tx,
    ),
  }
}

// ---------------------------------------------------------------------------
// Payment checks and double satisfaction
// ---------------------------------------------------------------------------

test audit_short_payment_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(98_999_999), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

test audit_untagged_payment_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      Output {
        address: key_address(lessor_key),
        value: from_lovelace(99_000_000),
        datum: NoDatum,
        reference_script: None,
      },
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

test audit_missing_fee_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(100_000_000), listing_ref()),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

test audit_fee_to_other_address_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(99_000_000), listing_ref()),
      tagged(key_address(thief_key), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

// Same seller, same pay_to, two listings: one output tagged for the first
// cannot pay the second, even if it carries both prices.
test audit_one_output_cannot_pay_two_listings() fail {
  let d2 = ListingDatum { ..listing(), lease_id: id_b() }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      listing_input(listing()),
      listing_input_at(
        listing_ref_2(),
        market_address(),
        listing_value(id_b()),
        d2,
      ),
    ],
    reference_inputs: [
      lease_input(lease(terms(False), 1)),
      lease_b_input(lease_b(1)),
    ],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(198_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(2_000_000), listing_ref()),
    ],
  }
  and {
    buy(listing(), listing_ref(), tx),
    buy(d2, listing_ref_2(), tx),
  }
}

// A Canon installment (tagged with the lease's reference) to the same address
// does not pay a listing.
test audit_installment_output_cannot_pay_listing() fail {
  let l = lease(terms(False), 0)
  let tx = Transaction {
    ..placeholder,
    inputs: [listing_input(listing()), lease_input(l)],
    outputs: [
      tagged(
        key_address(lessor_key),
        from_lovelace(100_000_000),
        fixtures.own_ref(),
      ),
      lease_output(LeaseDatum { ..l, paid: 1 }),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

// Two market instances (different treasury and fee): the tag is the listing's
// UTxO, unique across instances, so a payment for a listing of instance 1
// does not pay a listing of instance 2.
test audit_two_instances_do_not_share_payments() fail {
  let other_market = #"3b3b0000000000000000000000000000000000000000000000000014"
  let d2 = ListingDatum { ..listing(), lease_id: id_b() }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      listing_input(listing()),
      listing_input_at(
        listing_ref_2(),
        address.from_script(other_market),
        listing_value(id_b()),
        d2,
      ),
    ],
    reference_inputs: [
      lease_input(lease(terms(False), 1)),
      lease_b_input(lease_b(1)),
    ],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(200_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(2_000_000), listing_ref()),
    ],
  }
  and {
    buy(listing(), listing_ref(), tx),
    market.market.spend(
      policy,
      key_address(thief_key),
      0,
      Some(d2),
      Buy,
      listing_ref_2(),
      tx,
    ),
  }
}

// AUDIT M1: when pay_to == treasury, a single output carrying the larger of
// the two amounts (price - fee) satisfies both checks; the fee is never paid.
test attack_m1_pay_to_equal_to_treasury_skips_the_fee() fail {
  let d = ListingDatum { ..listing(), pay_to: treasury() }
  let tx = Transaction {
    ..buy_tx(d),
    outputs: [
      tagged(treasury(), from_lovelace(99_000_000), listing_ref()),
      to_buyer(listing_value(id())),
    ],
  }
  // Total received by the treasury/seller address: 99 ada, not 100.
  buy(d, listing_ref(), tx)
}

// ---------------------------------------------------------------------------
// R6: lessor authority through a listing
// ---------------------------------------------------------------------------

// The fix for M1: a listing paid to the treasury itself gets the whole price.
test audit_m1_treasury_listing_paid_in_full() {
  let d = ListingDatum { ..listing(), pay_to: treasury() }
  let tx = Transaction {
    ..buy_tx(d),
    outputs: [
      tagged(treasury(), from_lovelace(100_000_000), listing_ref()),
      to_buyer(listing_value(id())),
    ],
  }
  buy(d, listing_ref(), tx)
}

// Buying a cheap listing of lease B does not authorise acting on lease A.
test audit_cheap_listing_does_not_authorise_another_lease() fail {
  let a = lease(terms(False), 1)
  let d_b = ListingDatum { ..listing(), lease_id: id_b(), price: 1_000_000 }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      listing_input_at(
        listing_ref(),
        market_address(),
        listing_value(id_b()),
        d_b,
      ),
      lease_input(a),
    ],
    reference_inputs: [lease_b_input(lease_b(1))],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(990_000), listing_ref()),
      tagged(treasury(), from_lovelace(10_000), listing_ref()),
      lease_output(LeaseDatum { ..a, payout: key_address(thief_key) }),
    ],
  }
  and {
    buy(d_b, listing_ref(), tx),
    canon_spend(
      a,
      SetPayout { payout: key_address(thief_key) },
      fixtures.own_ref(),
      tx,
    ),
  }
}

// Spending a second (expensive) listing in a tx that pays only the first one.
test audit_second_listing_needs_its_own_payment() fail {
  let d2 = ListingDatum { ..listing(), lease_id: id_b() }
  let tx = Transaction {
    ..placeholder,
    inputs: [
      listing_input(ListingDatum { ..listing(), price: 1_000_000 }),
      listing_input_at(
        listing_ref_2(),
        market_address(),
        listing_value(id_b()),
        d2,
      ),
    ],
    reference_inputs: [
      lease_input(lease(terms(False), 1)),
      lease_b_input(lease_b(1)),
    ],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(990_000), listing_ref()),
      tagged(treasury(), from_lovelace(10_000), listing_ref()),
    ],
  }
  and {
    buy(ListingDatum { ..listing(), price: 1_000_000 }, listing_ref(), tx),
    buy(d2, listing_ref_2(), tx),
  }
}

// A listing naming lease A but holding lease B's token cannot be bought.
test audit_listing_naming_a_holding_b_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    inputs: [
      listing_input_at(
        listing_ref(),
        market_address(),
        listing_value(id_b()),
        listing(),
      ),
    ],
    reference_inputs: [
      lease_input(lease(terms(False), 1)),
      lease_b_input(lease_b(1)),
    ],
  }
  buy(listing(), listing_ref(), tx)
}

// Cancel requires the seller.
test audit_cancel_by_other_refused() fail {
  cancel(
    listing(),
    Transaction {
      ..placeholder,
      inputs: [listing_input(listing())],
      extra_signatories: [thief_key, buyer_key, lessee_key],
    },
  )
}

test audit_cancel_script_seller_without_withdrawal_refused() fail {
  let d = ListingDatum { ..listing(), seller: Script(seller_script) }
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      extra_signatories: [seller_script],
    },
  )
}

// AUDIT M3: a listing that holds a second lessor token (lease B) next to
// the advertised one (lease A) is sold for A's price, and the buyer acts as
// B's lessor in the same transaction (here: redirects B's payout).
test attack_m3_listing_with_extra_lessor_token_sells_both() fail {
  let b = lease_b(1)
  let value = listing_value(id()) |> assets.merge(lessor_token(id_b()))
  let tx = Transaction {
    ..placeholder,
    inputs: [
      listing_input_at(listing_ref(), market_address(), value, listing()),
      lease_b_input(b),
    ],
    reference_inputs: [lease_input(lease(terms(False), 1))],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
      to_buyer(value),
      lease_b_output(LeaseDatum { ..b, payout: key_address(buyer_key) }),
    ],
  }
  and {
    buy(listing(), listing_ref(), tx),
    canon_spend(b, SetPayout { payout: key_address(buyer_key) }, ref_b(), tx),
  }
}

// AUDIT M4: price in the very token being sold. The buyer pays the seller
// with the lessor token taken from the listing (fee rounds to 0), and in the
// same transaction acts as the lessor for free (redirects the payout).
test attack_m4_price_in_the_listed_token_gives_free_authority() fail {
  let l = lease(terms(False), 1)
  let d = ListingDatum {
    ..listing(),
    price_policy: policy,
    price_name: logic.lessor_name(id()),
    price: 1,
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [listing_input(d), lease_input(l)],
    outputs: [
      tagged(key_address(lessor_key), listing_value(id()), listing_ref()),
      lease_output(LeaseDatum { ..l, payout: key_address(thief_key) }),
    ],
    extra_signatories: [thief_key],
  }
  and {
    buy(d, listing_ref(), tx),
    canon_spend(
      l,
      SetPayout { payout: key_address(thief_key) },
      fixtures.own_ref(),
      tx,
    ),
  }
}

// ---------------------------------------------------------------------------
// lease_live
// ---------------------------------------------------------------------------

test audit_buy_without_lease_refused() fail {
  let tx = Transaction { ..buy_tx(listing()), reference_inputs: [] }
  buy(listing(), listing_ref(), tx)
}

// A token named like the state token, at a non-Canon address.
test audit_state_token_outside_canon_refused() fail {
  let fake = wallet_input(
    fixtures.own_ref(),
    thief_key,
    from_lovelace(2_000_000) |> add(policy, logic.state_name(id()), 1),
  )
  let tx = Transaction { ..buy_tx(listing()), reference_inputs: [fake] }
  buy(listing(), listing_ref(), tx)
}

// A token named like the state token under another policy, at the Canon
// address (anyone can send there).
test audit_state_token_other_policy_refused() fail {
  let raw: Data = lease(terms(False), 1)
  let fake = Input {
    output_reference: fixtures.own_ref(),
    output: Output {
      address: script_address(),
      value: from_lovelace(2_000_000)
        |> add(fixtures.attacker_policy, logic.state_name(id()), 1),
      datum: InlineDatum(raw),
      reference_script: None,
    },
  }
  let tx = Transaction { ..buy_tx(listing()), reference_inputs: [fake] }
  buy(listing(), listing_ref(), tx)
}

// Another lease's state token does not make this lease live.
test audit_other_lease_state_refused() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    reference_inputs: [lease_b_input(lease_b(1))],
  }
  buy(listing(), listing_ref(), tx)
}

// AUDIT M2: "a position of a closed lease cannot be sold" holds only across
// transactions. The lease being terminated (state token burned) in the same
// transaction still counts as live: here the buyer pays for the position and
// terminates in one go, using the listing input as the lessor's presence.
// The same holds with Purchase/Return/Expire.
test attack_m2_lease_closed_in_the_same_tx_counts_as_live() fail {
  let l = LeaseDatum {
    ..lease(terms(False), 1),
    default_declared_at: Some(3_000),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [listing_input(listing()), lease_input(l), buyer_wallet()],
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
      to_buyer(from_lovelace(deposit) |> assets.merge(lessor_token(id()))),
    ],
    mint: burn_state(),
    validity_range: interval.between(6_000, 6_500),
  }
  and {
    buy(listing(), listing_ref(), tx),
    canon_spend(l, Terminate, fixtures.own_ref(), tx),
    // The market's own predicate, directly: live while being burned.
    ml.lease_live(tx.inputs, tx.reference_inputs, policy, id()),
  }
}

// ---------------------------------------------------------------------------
// Datum, price and fee edge cases
// ---------------------------------------------------------------------------

test audit_zero_price_refused() fail {
  let d = ListingDatum { ..listing(), price: 0 }
  buy(d, listing_ref(), buy_tx(d))
}

test audit_negative_price_refused() fail {
  let d = ListingDatum { ..listing(), price: -100_000_000 }
  buy(d, listing_ref(), buy_tx(d))
}

test audit_unpayable_pay_to_refused() fail {
  let d = ListingDatum {
    ..listing(),
    pay_to: address.from_verification_key(#"00"),
  }
  let tx = Transaction {
    ..buy_tx(d),
    outputs: [
      tagged(d.pay_to, from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  buy(d, listing_ref(), tx)
}

// A currency no output can carry (ada policy with a name): never buyable...
test audit_unpayable_currency_cannot_be_bought() fail {
  let d = ListingDatum { ..listing(), price_name: "x" }
  buy(d, listing_ref(), buy_tx(d))
}

// ...but the seller can always take it back.
test audit_unpayable_currency_seller_can_cancel() {
  let d = ListingDatum { ..listing(), price_name: "x" }
  cancel(
    d,
    Transaction {
      ..placeholder,
      inputs: [listing_input(d)],
      extra_signatories: [lessor_key],
    },
  )
}

// A UTxO at the market with no datum is locked for good (Buy and Cancel).
test audit_no_datum_is_locked_buy() fail {
  market.market.spend(
    policy,
    treasury(),
    fee_bps,
    None,
    Buy,
    listing_ref(),
    buy_tx(listing()),
  )
}

test audit_no_datum_is_locked_cancel() fail {
  market.market.spend(
    policy,
    treasury(),
    fee_bps,
    None,
    Cancel,
    listing_ref(),
    Transaction {
      ..placeholder,
      inputs: [listing_input(listing())],
      extra_signatories: [lessor_key, thief_key, buyer_key, treasury_key],
    },
  )
}

// The token's destination is not constrained: the buyer may burn it or send
// it anywhere (only the buyer's own transaction is affected).
test audit_token_destination_is_unconstrained() {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(99_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
    mint: from_asset(policy, logic.lessor_name(id()), -1),
  }
  buy(listing(), listing_ref(), tx)
}

// AUDIT M5 (deployment): fee_bps is not range-checked. Above 10_000 the
// seller's share `price - fee` is negative, so any tagged output (even one
// with none of the price currency) satisfies it.
test attack_m5_fee_bps_above_10000_seller_gets_nothing() fail {
  let d = ListingDatum {
    ..listing(),
    price_policy: usd_policy,
    price_name: usd_name,
    price: 100,
  }
  let tx = Transaction {
    ..buy_tx(d),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(2_000_000), listing_ref()),
      tagged(
        treasury(),
        from_lovelace(2_000_000) |> add(usd_policy, usd_name, 200),
        listing_ref(),
      ),
    ],
  }
  buy_with(treasury(), 20_000, d, tx)
}

// AUDIT M5 (deployment): negative fee_bps: the seller must receive more
// than the price, and the treasury needs a tagged output with nothing in it.
test attack_m5_negative_fee_bps() fail {
  let tx = Transaction {
    ..buy_tx(listing()),
    outputs: [
      tagged(key_address(lessor_key), from_lovelace(101_000_000), listing_ref()),
      tagged(treasury(), from_lovelace(1_000_000), listing_ref()),
    ],
  }
  and {
    ml.fee(price, -100) == -1_000_000,
    buy_with(treasury(), -100, listing(), tx),
  }
}

// AUDIT M6: the fee rounds down to 0 when price * fee_bps < 10_000; a
// seller pricing in a coarse unit (here 99 units of a token) pays no fee.
test accepted_m6_fee_rounds_to_zero_for_small_unit_prices() {
  let d = ListingDatum {
    ..listing(),
    price_policy: usd_policy,
    price_name: usd_name,
    price: 99,
  }
  let tx = Transaction {
    ..buy_tx(d),
    outputs: [
      tagged(
        key_address(lessor_key),
        from_lovelace(2_000_000) |> add(usd_policy, usd_name, 99),
        listing_ref(),
      ),
    ],
  }
  and {
    ml.fee(99, fee_bps) == 0,
    buy(d, listing_ref(), tx),
  }
}

// AUDIT M7 (spec): the spec says a listing has no stake credential; the
// validator accepts one (staking rewards of the listing's ada go to whoever
// the address names).
test accepted_m7_listing_with_stake_credential_is_buyable() {
  let addr = market_address() |> address.with_delegation_key(thief_key)
  let tx = Transaction {
    ..buy_tx(listing()),
    inputs: [
      listing_input_at(listing_ref(), addr, listing_value(id()), listing()),
      buyer_wallet(),
    ],
  }
  buy(listing(), listing_ref(), tx)
}
