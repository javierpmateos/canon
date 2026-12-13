//// Test fixtures for the `market` validator. Not used by validators, so it
//// does not end up in any compiled script.
////
//// The fixture listing sells the lessor position of the Canon fixture lease
//// (canon/fixtures) for 1_000 ada; the platform fee is 100 bps (10 ada), so
//// the seller nets 990 ada.

use aiken/collection/list
use canon/fixtures.{
  key_address, lease, lease_input, lessor_key, policy, terms, wallet_input,
} as cf
use canon/logic
use cardano/address.{Address, VerificationKey}
use cardano/assets.{Assets, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use market/types.{ListingDatum}

/// Hash of the market script (any 28 bytes: tests call the validator directly).
pub const market_hash =
  #"3a2ce700000000000000000000000000000000000000000000000010"

pub const buyer_key =
  #"b0e7e200000000000000000000000000000000000000000000000011"

pub const treasury_key =
  #"7ea50000000000000000000000000000000000000000000000000012"

/// A script that may hold a listing's seller credential (a DAO, a multisig).
pub const seller_script =
  #"5c419700000000000000000000000000000000000000000000000013"

/// The seller of the fixture listing: the lessor of the Canon fixture lease.
pub const seller_key = lessor_key

pub const fee_bps = 100

pub const price = 1_000_000_000

/// `price` net of the fee: what the seller receives.
pub const net = 990_000_000

/// The platform's cut of `price`.
pub const cut = 10_000_000

pub fn market_address() -> Address {
  address.from_script(market_hash)
}

pub fn treasury() -> Address {
  key_address(treasury_key)
}

pub fn id() -> ByteArray {
  cf.id()
}

/// Where the listing UTxO sits.
pub fn listing_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

/// A second listing (another UTxO at the market).
pub fn listing_ref_2() -> OutputReference {
  OutputReference {
    transaction_id: #"ee00000000000000000000000000000000000000000000000000000000000000",
    output_index: 1,
  }
}

/// The buyer's wallet UTxO that funds the purchase.
pub fn buyer_ref() -> OutputReference {
  OutputReference {
    transaction_id: #"ff00000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
}

/// The fixture listing: the lessor position of the fixture lease, for `p`
/// lovelace, paid to the seller's key address.
pub fn listing(p: Int) -> ListingDatum {
  ListingDatum {
    seller: VerificationKey(seller_key),
    lease_id: id(),
    pay_to: key_address(seller_key),
    price_policy: "",
    price_name: "",
    price: p,
  }
}

/// 2 ada and the lessor token of lease `lease_id`.
pub fn position(lease_id: ByteArray) -> Assets {
  from_lovelace(2_000_000) |> add(policy, logic.lessor_name(lease_id), 1)
}

pub fn listing_output(d: ListingDatum, value: Assets) -> Output {
  let raw: Data = d
  Output {
    address: market_address(),
    value,
    datum: InlineDatum(raw),
    reference_script: None,
  }
}

pub fn listing_input(d: ListingDatum) -> Input {
  Input {
    output_reference: listing_ref(),
    output: listing_output(d, position(d.lease_id)),
  }
}

/// The fixture lease, open with one installment paid: its UTxO holds the state
/// token at the Canon script. Used as a reference input (or spent).
pub fn live_lease() -> Input {
  lease_input(lease(terms(False), 1))
}

pub fn buyer_funds() -> Input {
  wallet_input(buyer_ref(), buyer_key, from_lovelace(2_000_000_000))
}

/// The lessor token, now in the buyer's wallet.
pub fn to_buyer(lease_id: ByteArray) -> Output {
  Output {
    address: key_address(buyer_key),
    value: position(lease_id),
    datum: NoDatum,
    reference_script: None,
  }
}

/// An output paying `value` to `to`, tagged with the listing's reference.
pub fn pay(to: Address, value: Assets) -> Output {
  cf.payment(to, value, listing_ref())
}

/// The honest purchase of listing `d` priced in ada: net to `pay_to`, fee to
/// the treasury (when there is one), lessor token to the buyer, the lease as a
/// reference input.
pub fn buy_tx(d: ListingDatum) -> Transaction {
  let fee = d.price * fee_bps / 10_000
  let fee_out = if fee > 0 {
    [pay(treasury(), from_lovelace(fee))]
  } else {
    []
  }
  Transaction {
    ..placeholder,
    inputs: [listing_input(d), buyer_funds()],
    reference_inputs: [live_lease()],
    outputs: list.concat(
      [pay(d.pay_to, from_lovelace(d.price - fee)), ..fee_out],
      [to_buyer(d.lease_id)],
    ),
  }
}
