//// Canon: on-chain financial leases.
////
//// A lease is one UTxO at the `canon` script, holding the lessee's security
//// deposit and a unique *state token*. A second unique token, the *lessor
//// token*, is free to move: whoever holds it holds the lessor position and can
//// sell it like any native asset. Installments go to the datum's `payout`
//// address, which the lessor-token holder controls.
////
//// The lease model (installments, arrears, purchase option, assignable lessor
//// position) follows the financial-lease semantics of ERC-8348, adapted to
//// eUTxO.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// Protocol-wide values published through a contracts-library Settings
/// instance. Settings requires a single-field record (`Constr(0, [_])`), so the
/// values are wrapped in `config`.
pub type CanonSettings {
  config: CanonConfig,
}

pub type CanonConfig {
  /// Blocks new originations (an incident switch). It never blocks payments,
  /// purchases or returns: pausing must not push a lessee into arrears.
  originations_paused: Bool,
  /// The reference index for indexed leases (e.g. UVA or a CPI), as an
  /// integer with any fixed scale. Indexed amounts scale by
  /// `index_now / origin_index`.
  index: Int,
  /// When the index value was observed (POSIX ms). Leases use it to refuse a
  /// default while the index is stale (ERC-8348 liveness rule A).
  index_observed_at: Int,
  /// When the previous index value was observed. With the current one it shows
  /// whether the index has been fresh for the whole recovery grace before a
  /// default (ERC-8348 liveness rule B). The admin attests both times, as it
  /// attests the index itself.
  index_previous_observed_at: Int,
}

/// What the lessee agreed to. Times are POSIX milliseconds.
pub type LeaseTerms {
  /// Payment currency (`""`, `""` for ada).
  currency_policy: PolicyId,
  currency_name: AssetName,
  /// Installment amount before indexation, in the currency's smallest unit.
  installment: Int,
  /// Number of installments.
  installments: Int,
  /// Due time of installment 1; installment k is due at
  /// `first_due + (k - 1) * period`.
  first_due: Int,
  period: Int,
  /// Arrears tolerance after a due time before the lessor may default the lease.
  grace: Int,
  /// Price of the purchase option, before indexation. Exercisable once every
  /// installment is paid.
  purchase_price: Int,
  /// Whether installments and the purchase price follow the Settings index.
  indexed: Bool,
  /// Indexed leases: maximum age of the index for a default to be declared.
  /// Fixed by the lease, not by whoever publishes the index.
  index_tolerance: Int,
  /// Minimum time between declaring a default and terminating for it (> 0).
  termination_delay: Int,
  /// Prepayment policy. `None`: any installment may be paid at any time.
  /// `Some(w)`: installment k may be paid only from `due(k) - w` on (w >= 0),
  /// judged at the validity range's lower bound.
  prepay_window: Option<Int>,
  /// Late fee, before indexation like the installment, owed with an
  /// installment paid after its grace period (judged at the validity range's
  /// upper bound, so it cannot be dodged by back-dating). 0 = no late fee.
  late_fee: Int,
  /// Purchase-option deadline. `None`: the lessee may buy or return at any
  /// time after the last installment. `Some(w)`: once `w` has passed after the
  /// last due date, the lessor may close a fully paid lease the lessee has
  /// neither bought nor returned (`Expire`), keeping the deposit. Until then,
  /// and until the lessor acts, the lessee may still buy or return.
  option_window: Option<Int>,
}

/// The legal layer: what the on-chain lease points to off-chain.
pub type LegalRef {
  /// Hash of the signed lease agreement.
  agreement_hash: ByteArray,
  /// ISO 3166-1 alpha-2 country code, e.g. "AR".
  jurisdiction: ByteArray,
  /// Reference to the leased asset (serial number, registry id, hash...).
  asset_reference: ByteArray,
}

pub type LeaseDatum {
  /// 28-byte id derived from the origination seed; names both tokens.
  lease_id: ByteArray,
  /// Who pays and holds the leased asset (key, or script via withdraw-0).
  lessee: Credential,
  /// Where installments and the purchase price go.
  payout: Address,
  terms: LeaseTerms,
  legal: LegalRef,
  /// The Settings index at origination (the base of indexation).
  origin_index: Int,
  /// Installments paid so far.
  paid: Int,
  /// When a default was declared, if one is in force. Arrears need no flag:
  /// they follow from the schedule, the payments and the time.
  default_declared_at: Option<Int>,
}

pub type MintAction {
  /// Create a lease. `seed` is a UTxO spent by this transaction; it makes the
  /// lease id unique.
  Originate { seed: OutputReference }
  /// Burn Canon tokens (closing a lease, or a holder discarding a lessor token).
  Burn
}

pub type LeaseAction {
  /// Pay the next installment. Anyone may pay on the lessee's behalf. Paying
  /// everything due cures a declared default.
  Pay
  /// Lessee exercises the purchase option after the last installment.
  Purchase
  /// Lessee ends the lease without purchasing, after the last installment.
  Return
  /// Lessor-token holder declares a default on a lease in arrears past its
  /// grace period. Curable by paying.
  DeclareDefault
  /// Lessor-token holder terminates a defaulted lease after the termination
  /// delay, keeping the deposit.
  Terminate
  /// Lessor-token holder redirects future payments (e.g. after selling the
  /// lessor token, in the same transaction).
  SetPayout { payout: Address }
  /// Lessor-token holder closes a fully paid lease whose purchase option has
  /// lapsed (`option_window`), keeping the deposit.
  Expire
}
