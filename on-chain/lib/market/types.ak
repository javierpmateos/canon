//// Canon Market: a secondary market for lessor positions.
////
//// A listing is one UTxO at the `market` script holding a lessor token (the
//// right to collect a lease's installments) and a datum with the asking
//// price. Anyone may buy it by paying the price, without the seller online;
//// the seller may cancel it. The platform keeps `fee_bps` of each sale.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}

pub type ListingDatum {
  /// Who may cancel the listing: a key (signature) or a script (withdraw-0),
  /// through contracts-library `authorization`.
  seller: Credential,
  /// The lease whose lessor token the listing holds.
  lease_id: ByteArray,
  /// Where the price, net of the platform fee, goes.
  pay_to: Address,
  /// Price currency (`""`, `""` for ada) and amount, in its smallest unit.
  price_policy: PolicyId,
  price_name: AssetName,
  price: Int,
}

pub type MarketAction {
  /// Pay the price and take the lessor token.
  Buy
  /// The seller takes the listing back.
  Cancel
}
