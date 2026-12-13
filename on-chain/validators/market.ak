//// Canon Market: listings of lessor positions (see lib/market/types.ak).
////
//// Parameters: the Canon policy (whose lessor tokens are traded), the
//// platform treasury and its fee in basis points.
////
//// While listed, the lessor token sits in a script input that only a buyer
//// paying the full price, or the seller, can spend. Canon counts a lessor
//// token in any input outside the Canon script as the lessor's presence (R6),
//// so in the Buy transaction the buyer may already act as the new lessor,
//// e.g. `SetPayout` to itself, atomically. That is intended: it is the
//// purchased right.

use aiken/collection/dict
use canon/logic.{lessor_name, payable, state_name}
use cardano/address.{Address}
use cardano/assets.{PolicyId, quantity_of, tokens}
use cardano/transaction.{OutputReference, Transaction, find_input}
use contracts_library/authorization.{is_authorized}
use market/logic.{fee} as ml
use market/types.{Buy, Cancel, ListingDatum, MarketAction}

validator market(canon_policy: PolicyId, treasury: Address, fee_bps: Int) {
  spend(
    datum: Option<ListingDatum>,
    action: MarketAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(listing) = datum
    when action is {
      Cancel ->
        is_authorized(listing.seller, tx.extra_signatories, tx.withdrawals)
      Buy -> {
        expect Some(own) = find_input(tx.inputs, own_ref)
        let cut = fee(listing.price, fee_bps)
        // A listing paid to the treasury itself owes the whole price there:
        // one output would otherwise count as both shares (audit M1).
        let seller_share = if listing.pay_to == treasury {
          listing.price
        } else {
          listing.price - cut
        }
        and {
          // A fee outside [0, 100%] is a deployment error; refuse to trade
          // rather than pay the seller nothing (audit M5).
          fee_bps >= 0,
          fee_bps <= 10_000,
          listing.price > 0,
          // Paying with Canon tokens would let the buyer pay the seller with
          // the very token it is taking (audit M4).
          listing.price_policy != canon_policy,
          payable(listing.pay_to),
          // The listing holds the position it advertises and no other Canon
          // token: an extra lessor token would be sold, and its authority
          // given away, at this listing's price (audit M3).
          dict.to_pairs(tokens(own.output.value, canon_policy)) == [
            Pair(lessor_name(listing.lease_id), 1),
          ],
          // The lease is open and stays open in this transaction: a buyer
          // never pays for a position being closed alongside (audit M2).
          ml.lease_live(
            tx.inputs,
            tx.reference_inputs,
            canon_policy,
            listing.lease_id,
          ),
          quantity_of(tx.mint, canon_policy, state_name(listing.lease_id)) == 0,
          ml.paid(
            tx.outputs,
            listing.pay_to,
            listing.price_policy,
            listing.price_name,
            seller_share,
            own_ref,
          ),
          or {
            cut == 0,
            listing.pay_to == treasury,
            ml.paid(
              tx.outputs,
              treasury,
              listing.price_policy,
              listing.price_name,
              cut,
              own_ref,
            ),
          },
        }
      }
    }
  }

  else(_) {
    fail
  }
}
