//// Resolver: optimistic outcome reporting with a DAO court.
////
//// A market that names this script as its resolver is resolved in one of two
//// ways. Anyone may assert an outcome with a bond; if nobody disputes it before
//// its liveness window ends, it stands and anyone can finalize it. A dispute
//// matches the bond and escalates to a contracts-library DAO proposal whose
//// three options are the three court effect scripts; when that poll closes,
//// its winning effect is the ruling. The side the ruling agrees with takes
//// both bonds.
////
//// The market only asks for this script's withdraw-0. Following the library's
//// caution on script authorizers, the withdraw handler approves a transaction
//// only if EVERY market resolution in it that relies on this resolver is
//// backed by an assertion of the same market that finalizes or is ruled on in
//// that transaction; the assertion's own validator checks the outcome.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction,
}
use contracts_library/dao/types.{
  Draft, EndProposal, ProposalDatum, ProposalRedeemer,
} as dao
use moiety/types.{
  Assert, AssertionDatum, AssertionSpend, BindCourt, CourtEffects, Dispute,
  Disputed, Finalize, ForfeitOf, Invalid, MarketDatum, MarketId, MarketSpend,
  NoWins, Outcome, Pending, ProtocolParams, Resolve, ResolverMint, Retire, Rule,
  Withdraw, YesWins,
}
use moiety/utils.{
  derive_id, ends_by, find_market, paid_with_tag, redeemer_of, script_address,
  starts_after, starts_from, upper_end,
}

// ## Assertion NFTs

/// Minting policy of assertion NFTs. `params` is read only for `Assert`.
pub fn validate_mint(
  market_policy: PolicyId,
  read_params: fn() -> ProtocolParams,
  redeemer: ResolverMint,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  when redeemer is {
    Assert { seed, output_index } -> {
      let params = read_params()
      let id = derive_id(seed)
      expect list.any(tx.inputs, fn(input) { input.output_reference == seed })
      expect [Pair(name, 1)] = dict.to_pairs(assets.tokens(tx.mint, policy_id))
      expect name == id
      expect Some(output) = list.at(tx.outputs, output_index)
      expect  
          Output {
            address,
            value,
            datum: InlineDatum(raw),
            reference_script: None,
          }
        = output
      expect datum: AssertionDatum = raw
      let terms = find_market(tx.reference_inputs, market_policy, datum.market)
      and {
        !params.paused,
        address == script_address(policy_id),
        assets.without_lovelace(value) == assets.from_asset(policy_id, id, 1),
        terms.resolver == Script(policy_id),
        terms.outcome == None,
        starts_from(tx.validity_range, terms.close_time),
        ends_by(tx.validity_range, terms.resolve_deadline),
        datum.status == Pending,
        datum.bond >= params.min_bond,
        assets.lovelace_of(value) >= datum.bond,
        datum.asserted_at >= upper_end(tx.validity_range),
        datum.liveness_end == datum.asserted_at + params.liveness,
        // An assertion that could only finalize after the deadline is useless.
        datum.liveness_end < terms.resolve_deadline,
      }
    }
    // Assertion NFTs only ever burn when their UTxO ends (checked there).
    Retire ->
      list.all(
        dict.to_pairs(assets.tokens(tx.mint, policy_id)),
        fn(Pair(_, quantity)) { quantity < 0 },
      )
  }
}

// ## Assertion UTxOs

pub fn validate_assertion(
  market_policy: PolicyId,
  proposal_policy: PolicyId,
  court: CourtEffects,
  read_params: fn() -> ProtocolParams,
  datum: AssertionDatum,
  redeemer: AssertionSpend,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )
  expect Script(own_policy) = own_input.output.address.payment_credential
  expect [Pair(id, 1)] = dict.to_pairs(
    assets.tokens(own_input.output.value, own_policy),
  )
  let held = assets.lovelace_of(own_input.output.value)
  let retired = assets.quantity_of(tx.mint, own_policy, id) == -1
  let tag: Data = own_ref

  when redeemer is {
    Dispute { output_index } -> {
      expect Pending = datum.status
      expect Some((next_datum, next_value)) = continuation(
        tx.outputs,
        output_index,
        own_input,
      )
      expect Disputed { disputed_at, court: None, .. } = next_datum.status
      and {
        ends_by(tx.validity_range, datum.liveness_end),
        disputed_at >= upper_end(tx.validity_range),
        next_datum == AssertionDatum { ..datum, status: next_datum.status },
        assets.lovelace_of(next_value) >= held + datum.bond,
      }
    }

    BindCourt { proposal, output_index } -> {
      expect Disputed { disputer, disputed_at, court: None } = datum.status
      expect Some((next_datum, next_value)) = continuation(
        tx.outputs,
        output_index,
        own_input,
      )
      let poll = find_poll(tx.reference_inputs, proposal_policy, proposal)
      expect Draft { .. } = poll.status
      and {
        // The poll's options are exactly the three rulings, in order, and it
        // was opened after the dispute: no pre-cooked poll can be bound.
        poll.results == [court.yes_wins, court.no_wins, court.invalid],
        poll.start_time >= disputed_at,
        next_datum == AssertionDatum {
          ..datum,
          status: Disputed { disputer, disputed_at, court: Some(proposal) },
        },
        assets.lovelace_of(next_value) >= held,
      }
    }

    Finalize -> {
      expect Pending = datum.status
      and {
        retired,
        starts_after(tx.validity_range, datum.liveness_end),
        resolved_to(tx, market_policy, datum.market) == Some(datum.outcome),
        paid_with_tag(tx.outputs, datum.proposer, tag) >= held,
      }
    }

    Rule -> {
      expect Disputed { disputer, court: Some(proposal), .. } = datum.status
      let ruling = court_ruling(tx, proposal_policy, proposal, court)
      let winner = if ruling == datum.outcome {
        datum.proposer
      } else {
        disputer
      }
      and {
        retired,
        resolved_to(tx, market_policy, datum.market) == Some(ruling),
        paid_with_tag(tx.outputs, winner, tag) >= held,
      }
    }

    Withdraw -> {
      let terms = find_market(tx.reference_inputs, market_policy, datum.market)
      and {
        retired,
        when terms.outcome is {
          // Settled some other way: grade the claim against the outcome.
          Some(outcome) ->
            when datum.status is {
              Pending ->
                if outcome == datum.outcome {
                  paid_with_tag(tx.outputs, datum.proposer, tag) >= held
                } else {
                  let params = read_params()
                  let receipt: Data = ForfeitOf { assertion: id }
                  paid_with_tag(tx.outputs, params.treasury, receipt) >= held
                }
              Disputed { disputer, .. } -> {
                let winner = if outcome == datum.outcome {
                  datum.proposer
                } else {
                  disputer
                }
                paid_with_tag(tx.outputs, winner, tag) >= held
              }
            }
          // Never settled by the deadline: nobody was proven wrong, so every
          // party gets its own bond back.
          None -> and {
              starts_after(tx.validity_range, terms.resolve_deadline),
              when datum.status is {
                Pending ->
                  paid_with_tag(tx.outputs, datum.proposer, tag) >= held
                Disputed { disputer, .. } ->
                  if disputer == datum.proposer {
                    paid_with_tag(tx.outputs, disputer, tag) >= held
                  } else {
                    and {
                      paid_with_tag(tx.outputs, disputer, tag) >= datum.bond,
                      paid_with_tag(tx.outputs, datum.proposer, tag) >= held - datum.bond,
                    }
                  }
              },
            }
        },
      }
    }
  }
}

/// The assertion's next state: same address, same NFT, no reference script.
fn continuation(
  outputs: List<Output>,
  output_index: Int,
  own_input: Input,
) -> Option<(AssertionDatum, assets.Assets)> {
  expect Some(output) = list.at(outputs, output_index)
  expect  
      Output { address, value, datum: InlineDatum(raw), reference_script: None }
    = output
  expect next: AssertionDatum = raw
  if address == own_input.output.address && assets.without_lovelace(value) == assets.without_lovelace(
    own_input.output.value,
  ) {
    Some((next, value))
  } else {
    None
  }
}

/// The outcome a market input of this transaction is being resolved to.
pub fn resolved_to(
  tx: Transaction,
  market_policy: PolicyId,
  market: MarketId,
) -> Option<Outcome> {
  when
    list.find(
      tx.inputs,
      fn(input) {
        input.output.address.payment_credential == Script(market_policy) && assets.quantity_of(
          input.output.value,
          market_policy,
          market,
        ) == 1
      },
    )
  is {
    Some(input) ->
      when redeemer_of(tx, Spend(input.output_reference)) is {
        Some(raw) -> {
          expect Resolve { outcome, .. }: MarketSpend = raw
          Some(outcome)
        }
        None -> None
      }
    None -> None
  }
}

/// A DAO proposal UTxO, read as a reference input, by its NFT name.
fn find_poll(
  reference_inputs: List<Input>,
  proposal_policy: PolicyId,
  proposal: AssetName,
) -> ProposalDatum {
  expect Some(input) = list.find(
    reference_inputs,
    fn(input) {
      input.output.address.payment_credential == Script(proposal_policy) && assets.quantity_of(
        input.output.value,
        proposal_policy,
        proposal,
      ) == 1
    },
  )
  expect InlineDatum(raw) = input.output.datum
  expect poll: ProposalDatum = raw
  poll
}

/// The ruling of the bound poll, closed in this very transaction. The DAO's
/// proposal validator has already checked that the declared winner matches
/// the tally; here we only map the winning effect script to an outcome.
fn court_ruling(
  tx: Transaction,
  proposal_policy: PolicyId,
  proposal: AssetName,
  court: CourtEffects,
) -> Outcome {
  expect Some(input) = list.find(
    tx.inputs,
    fn(input) {
      input.output.address.payment_credential == Script(proposal_policy) && assets.quantity_of(
        input.output.value,
        proposal_policy,
        proposal,
      ) == 1
    },
  )
  expect Some(raw) = redeemer_of(tx, Spend(input.output_reference))
  expect EndProposal{winner: Some(effect)}: ProposalRedeemer = raw
  ruling_of(court, effect)
}

fn ruling_of(court: CourtEffects, effect: ScriptHash) -> Outcome {
  if effect == court.yes_wins {
    YesWins
  } else if effect == court.no_wins {
    NoWins
  } else if effect == court.invalid {
    Invalid
  } else {
    fail @"winning effect is not a court ruling"
  }
}

// ## Authorization (withdraw-0)

/// Approves the transaction only if every market resolved in it that names
/// this resolver is backed by one of its assertions finalizing or being ruled
/// on in the same transaction.
pub fn validate_authorization(
  market_policy: PolicyId,
  own_hash: ScriptHash,
  tx: Transaction,
) -> Bool {
  let relying = list.filter_map(
    tx.inputs,
    fn(input) {
      if input.output.address.payment_credential == Script(market_policy) {
        expect InlineDatum(raw) = input.output.datum
        expect terms: MarketDatum = raw
        if terms.resolver == Script(own_hash) {
          expect [Pair(market, 1)] = dict.to_pairs(
            assets.tokens(input.output.value, market_policy),
          )
          Some(market)
        } else {
          None
        }
      } else {
        None
      }
    },
  )
  let concluding = list.filter_map(
    tx.inputs,
    fn(input) {
      if input.output.address.payment_credential == Script(own_hash) {
        expect Some(raw) = redeemer_of(tx, Spend(input.output_reference))
        expect action: AssertionSpend = raw
        when action is {
          Finalize | Rule -> {
            expect InlineDatum(datum_raw) = input.output.datum
            expect assertion: AssertionDatum = datum_raw
            Some(assertion.market)
          }
          _ -> None
        }
      } else {
        None
      }
    },
  )
  relying != [] && list.all(
    relying,
    fn(market) { list.has(concluding, market) },
  )
}

/// The resolver's stake credential may be registered (so it can be withdrawn
/// from) but never deregistered or delegated.
pub fn validate_publish(certificate: Certificate) -> Bool {
  when certificate is {
    RegisterCredential { .. } -> True
    _ -> False
  }
}
