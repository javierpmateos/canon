//// The Canon lease validator: one script that is both the minting policy of
//// the lease tokens and the spending validator of lease UTxOs (same hash, so
//// the policy id is the script's own payment credential and no parameter
//// cycle is needed).
////
//// Parameters identify the contracts-library Settings instance that publishes
//// the index and the origination switch.

use aiken/collection/dict
use canon/logic
use canon/types.{
  Burn, DeclareDefault, Expire, LeaseAction, LeaseDatum, MintAction, Originate,
  Pay, Purchase, Return, SetPayout, Terminate,
}
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId, quantity_of, tokens}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, find_input}
use contracts_library/authorization.{is_authorized}

validator canon(settings_policy: PolicyId, settings_name: AssetName) {
  mint(redeemer: MintAction, policy_id: PolicyId, self: Transaction) {
    when redeemer is {
      Originate { seed } -> {
        let id = logic.lease_id(seed)
        let settings = logic.read_settings(self, settings_policy, settings_name).config
        // Exactly the lessor token and the state token, one each. Dict keys are
        // sorted, and the lessor prefix (0x00) sorts before the state one (0x01).
        expect [Pair(lessor, 1),
              Pair(state, 1)] = self.mint
          |> tokens(policy_id)
          |> dict.to_pairs()
        let out = logic.continuing_output(self.outputs, policy_id, id)
        expect InlineDatum(raw) = out.datum
        expect lease: LeaseDatum = raw
        and {
          !settings.originations_paused,
          settings.index > 0,
          // The seed is spent here, so this id can never be minted again.
          find_input(self.inputs, seed) != None,
          lessor == logic.lessor_name(id),
          state == logic.state_name(id),
          // The state token starts its life locked at this very script.
          out.address.payment_credential == Script(policy_id),
          out.reference_script == None,
          // The lease carries its state token and no other Canon token. A
          // lessor token (its own or another lease's) locked in a lease input,
          // which anyone can spend with Pay, would let anyone act as that lessor.
          dict.to_pairs(tokens(out.value, policy_id)) == [Pair(state, 1)],
          // Installments must have somewhere to go.
          logic.payable(lease.payout),
          lease.lease_id == id,
          lease.paid == 0,
          lease.default_declared_at == None,
          lease.origin_index == settings.index,
          logic.sane_terms(lease.terms),
          // The lessee signs (or its script approves) the terms.
          is_authorized(lease.lessee, self.extra_signatories, self.withdrawals),
          // Two parties: the payout's key signs too and receives the lessor
          // token, so the lessor position is held by whoever collects.
          logic.lessor_consents(
            self.outputs,
            policy_id,
            lessor,
            lease.payout,
            self.extra_signatories,
          ),
        }
      }

      // Burning is always allowed: the spend handler decides when a lease's
      // state token may be burned, and a lessor token can only be burned by
      // whoever holds it.
      Burn ->
        dict.foldl(
          tokens(self.mint, policy_id),
          True,
          fn(_name, quantity, ok) { ok && quantity < 0 },
        )
    }
  }

  spend(
    datum: Option<LeaseDatum>,
    redeemer: LeaseAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(lease) = datum
    expect Some(own) = find_input(self.inputs, own_ref)
    expect Script(policy_id) = own.output.address.payment_credential
    let id = lease.lease_id
    let terms = lease.terms
    // Only genuine leases (originated through the policy above) carry the
    // state token; anything else sent to this address is not a lease.
    expect quantity_of(own.output.value, policy_id, logic.state_name(id)) == 1

    let settings = fn() {
      logic.read_settings(self, settings_policy, settings_name).config
    }
    let index_now = fn() {
      if terms.indexed {
        // A zero or negative index would make installments free: while the
        // published index is unusable the payment path is closed (and so,
        // through `index_allows_default`, is every default action).
        let index = settings().index
        expect index > 0
        index
      } else {
        lease.origin_index
      }
    }
    let index_allows_default = fn() {
      or {
        !terms.indexed,
        logic.index_allows_default(
          settings(),
          terms.index_tolerance,
          self.validity_range,
        ),
      }
    }
    let lessee_signed = fn() {
      is_authorized(lease.lessee, self.extra_signatories, self.withdrawals)
    }
    let lessor_signed = fn() { logic.lessor_present(self, policy_id, id) }
    let continues_as = fn(expected: LeaseDatum) {
      logic.continues_with(
        logic.continuing_output(self.outputs, policy_id, id),
        own.output.address,
        own.output.value,
        expected,
      )
    }

    when redeemer is {
      Pay -> {
        let next = lease.paid + 1
        // A late installment carries the late fee, indexed like it. With a
        // fee in the terms the transaction needs a finite upper bound.
        let fee = if terms.late_fee > 0 && logic.late(
          terms,
          next,
          self.validity_range,
        ) {
          terms.late_fee
        } else {
          0
        }
        let amount = logic.indexed(
          terms.installment,
          terms,
          lease.origin_index,
          index_now(),
        ) + logic.indexed(fee, terms, lease.origin_index, index_now())
        // Paying everything due cures a declared default. "Due" is judged at
        // the validity range's upper bound, which can only overstate the time,
        // so a payer cannot cure early by back-dating the transaction.
        let default_after = when lease.default_declared_at is {
          None -> None
          Some(_) ->
            if next == terms.installments || logic.due(terms, next + 1) >= logic.deadline(
              self.validity_range,
            ) {
              None
            } else {
              lease.default_declared_at
            }
        }
        and {
          next <= terms.installments,
          logic.payable_now(terms, next, self.validity_range),
          logic.paid_to(self.outputs, lease.payout, terms, amount, own_ref),
          continues_as(
            LeaseDatum {
              ..lease,
              paid: next,
              default_declared_at: default_after,
            },
          ),
        }
      }

      Purchase -> {
        let price = logic.indexed(
          terms.purchase_price,
          terms,
          lease.origin_index,
          index_now(),
        )
        and {
          lease.paid == terms.installments,
          lessee_signed(),
          logic.paid_to(self.outputs, lease.payout, terms, price, own_ref),
          logic.burns_state(self.mint, policy_id, id),
        }
      }

      Return -> and {
          lease.paid == terms.installments,
          lessee_signed(),
          logic.burns_state(self.mint, policy_id, id),
        }

      DeclareDefault -> {
        let now = logic.now(self.validity_range)
        // Recorded at the upper bound: never earlier than the real time, so
        // the termination delay cannot be shortened by back-dating.
        let declared_at = logic.deadline(self.validity_range)
        and {
          lease.default_declared_at == None,
          lease.paid < terms.installments,
          // Strictly after the grace period of the first unpaid installment.
          now > logic.due(terms, lease.paid + 1) + terms.grace,
          // ERC-8348 liveness: no default while the lessee may have been
          // unable to pay (stale or unusable index, or within the recovery
          // grace after an outage).
          index_allows_default(),
          lessor_signed(),
          continues_as(
            LeaseDatum { ..lease, default_declared_at: Some(declared_at) },
          ),
        }
      }

      Terminate ->
        when lease.default_declared_at is {
          None -> False
          Some(declared_at) -> and {
              logic.now(self.validity_range) > declared_at + terms.termination_delay,
              index_allows_default(),
              lessor_signed(),
              logic.burns_state(self.mint, policy_id, id),
            }
        }

      // The purchase option lapsed: a fully paid lease the lessee neither
      // bought nor returned once the option window passed. No index is
      // involved, so no liveness rule applies.
      Expire ->
        when terms.option_window is {
          None -> False
          Some(w) -> and {
              lease.paid == terms.installments,
              logic.now(self.validity_range) > logic.due(
                terms,
                terms.installments,
              ) + w,
              lessor_signed(),
              logic.burns_state(self.mint, policy_id, id),
            }
        }

      SetPayout { payout } -> and {
          lessor_signed(),
          // Never an address no payment can reach (see `logic.payable`).
          logic.payable(payout),
          continues_as(LeaseDatum { ..lease, payout }),
        }
    }
  }

  else(_) {
    fail
  }
}
