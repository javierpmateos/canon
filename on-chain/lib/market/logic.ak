//// Pure predicates of the Canon Market (validators/market.ak).

use aiken/collection/list
use canon/logic.{state_name}
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, quantity_of}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference}

/// The platform fee of a sale: `fee_bps` basis points of the price, rounded
/// down (the seller keeps the remainder).
pub fn fee(price: Int, fee_bps: Int) -> Int {
  price * fee_bps / 10_000
}

/// Some output pays at least `amount` of the price currency to `to`, tagged
/// with `tag` (the listing's output reference) as inline datum. The tag makes
/// each payment count for exactly one listing, so one output cannot pay for
/// two listings bought in the same transaction (double satisfaction), nor for
/// a listing and a Canon installment (tagged with the lease's reference).
pub fn paid(
  outputs: List<Output>,
  to: Address,
  policy: PolicyId,
  name: AssetName,
  amount: Int,
  tag: OutputReference,
) -> Bool {
  let tag_data: Data = tag
  list.any(
    outputs,
    fn(o) {
      and {
        o.address == to,
        quantity_of(o.value, policy, name) >= amount,
        o.datum == InlineDatum(tag_data),
      }
    },
  )
}

/// The lease is still open: its state token sits at the Canon script, in a
/// spent input or a reference input. A buyer never pays for the position of
/// a lease that was purchased, returned, terminated or expired.
pub fn lease_live(
  inputs: List<Input>,
  reference_inputs: List<Input>,
  canon_policy: PolicyId,
  lease_id: ByteArray,
) -> Bool {
  let holds_state = fn(i: Input) {
    and {
      i.output.address.payment_credential == Script(canon_policy),
      quantity_of(i.output.value, canon_policy, state_name(lease_id)) == 1,
    }
  }
  or {
    list.any(reference_inputs, holds_state),
    list.any(inputs, holds_state),
  }
}
