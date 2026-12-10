//// Resolver: optimistic outcome reporting with a DAO court.
////
//// A market that names this script as its resolver is resolved in one of two
//// ways. Anyone may assert an outcome by locking the market's bond; if nobody
//// disputes it before its liveness window ends, it stands and anyone can
//// finalize it. A dispute locks the same bond and is taken to a court: a
//// contracts-library DAO poll whose three options are the three court ruling
//// scripts, opened in the very transaction that binds it to the dispute. When
//// the poll closes, its winning ruling script mints a permanent receipt named
//// after the poll; anyone then applies that ruling. The side the ruling
//// agrees with takes both bonds.
////
//// Every parameter comes from the market itself (bond, liveness, court
//// window, treasury), so Settings has no say over a live market's
//// resolution.
////
//// The market only asks for this script's withdraw-0. Following the library's
//// caution on script authorizers, the withdraw handler approves a transaction
//// only if EVERY market resolution in it that relies on this resolver is
//// backed by an assertion of the same market that finalizes or is ruled on in
//// that transaction; the assertion's own validator checks the outcome.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction,
}
use contracts_library/dao/types.{Draft, ProposalDatum} as dao
use moiety/types.{
  Assert, AssertionDatum, AssertionSpend, BindCourt, CourtEffects, Dispute,
  Disputed, Finalize, ForfeitOf, Invalid, MarketDatum, MarketId, MarketSpend,
  NoWins, Outcome, Pending, Resolve, ResolverMint, Retire, Rule, Withdraw,
  YesWins,
}
use moiety/utils.{
  derive_id, ends_by, find_market, inputs_at, paid_with_tag, redeemer_of,
  script_address, starts_after, starts_from, upper_end, well_formed_address,
}

// ## Assertion NFTs

/// Minting policy of assertion NFTs. Reads only the market.
pub fn validate_mint(
  market_policy: PolicyId,
  redeemer: ResolverMint,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  when redeemer is {
    Assert { seed, output_index } -> {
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
      let now = upper_end(tx.validity_range)
      and {
        address == script_address(policy_id),
        assets.without_lovelace(value) == assets.from_asset(policy_id, id, 1),
        terms.resolver == Script(policy_id),
        terms.outcome == None,
        starts_from(tx.validity_range, terms.close_time),
        datum.status == Pending,
        // The market's bond, exactly: nobody can price challengers out.
        datum.bond == terms.bond,
        assets.lovelace_of(value) >= datum.bond,
        // Stamped with the transaction's own upper bound, never backdated.
        datum.asserted_at == now,
        datum.liveness_end == now + terms.liveness,
        // Room is left for a full court before the deadline.
        datum.liveness_end + terms.court_window <= terms.resolve_deadline,
        well_formed_address(datum.proposer),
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
      expect Disputed { disputer, disputed_at, court: None } = next_datum.status
      let terms = find_market(tx.reference_inputs, market_policy, datum.market)
      and {
        // A settled market has nothing left to dispute.
        terms.outcome == None,
        ends_by(tx.validity_range, datum.liveness_end),
        disputed_at == upper_end(tx.validity_range),
        well_formed_address(disputer),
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
      // The poll is created in this very transaction, and this is the only
      // assertion in it: one poll can only ever judge one dispute.
      expect assets.quantity_of(tx.mint, proposal_policy, proposal) == 1
      expect [_] = inputs_at(tx.inputs, own_policy)
      let poll = new_poll(tx.outputs, proposal_policy, proposal)
      expect Draft { .. } = poll.status
      and {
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
      expect Some(ruling) = receipt_ruling(tx.reference_inputs, court, proposal)
      and {
        retired,
        resolved_to(tx, market_policy, datum.market) == Some(ruling),
        paid_with_tag(tx.outputs, winner(datum, disputer, ruling), tag) >= held,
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
                  let receipt: Data = ForfeitOf { assertion: id }
                  paid_with_tag(tx.outputs, terms.treasury, receipt) >= held
                }
              Disputed { disputer, .. } ->
                paid_with_tag(tx.outputs, winner(datum, disputer, outcome), tag) >= held
            }
          // Never settled by the deadline.
          None -> and {
              starts_after(tx.validity_range, terms.resolve_deadline),
              when datum.status is {
                // Nobody finalized an undisputed claim: its bond goes home.
                Pending ->
                  paid_with_tag(tx.outputs, datum.proposer, tag) >= held
                // The disputer never took the claim to court although the
                // market left room for one: the claim stands for the bonds.
                Disputed { court: None, .. } ->
                  paid_with_tag(tx.outputs, datum.proposer, tag) >= held
                Disputed { disputer, court: Some(proposal), .. } ->
                  when receipt_ruling(tx.reference_inputs, court, proposal) is {
                    // The court ruled but nobody applied it in time: the
                    // ruling still decides who was right.
                    Some(ruling) ->
                      paid_with_tag(
                        tx.outputs,
                        winner(datum, disputer, ruling),
                        tag,
                      ) >= held
                    // The court never ruled: each side takes its bond back.
                    None ->
                      if disputer == datum.proposer {
                        paid_with_tag(tx.outputs, disputer, tag) >= held
                      } else {
                        and {
                          paid_with_tag(tx.outputs, disputer, tag) >= datum.bond,
                          paid_with_tag(tx.outputs, datum.proposer, tag) >= held - datum.bond,
                        }
                      }
                  }
              },
            }
        },
      }
    }
  }
}

/// Who takes the bonds when the truth is `outcome`.
fn winner(datum: AssertionDatum, disputer: Address, outcome: Outcome) -> Address {
  if outcome == datum.outcome {
    datum.proposer
  } else {
    disputer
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

/// The DAO proposal created in this transaction, read from its output.
fn new_poll(
  outputs: List<Output>,
  proposal_policy: PolicyId,
  proposal: AssetName,
) -> ProposalDatum {
  expect Some(output) = list.find(
    outputs,
    fn(output) {
      output.address.payment_credential == Script(proposal_policy) && assets.quantity_of(
        output.value,
        proposal_policy,
        proposal,
      ) == 1
    },
  )
  expect InlineDatum(raw) = output.datum
  expect poll: ProposalDatum = raw
  poll
}

/// The ruling recorded for `proposal`, if one of the court scripts left its
/// receipt (a reference input at the court script holding a token of the
/// court's policy named after the poll).
pub fn receipt_ruling(
  reference_inputs: List<Input>,
  court: CourtEffects,
  proposal: AssetName,
) -> Option<Outcome> {
  let has_receipt = fn(ruling_script: ScriptHash) {
    list.any(
      reference_inputs,
      fn(input) {
        input.output.address.payment_credential == Script(ruling_script) && assets.quantity_of(
          input.output.value,
          ruling_script,
          proposal,
        ) == 1
      },
    )
  }
  if has_receipt(court.yes_wins) {
    Some(YesWins)
  } else if has_receipt(court.no_wins) {
    Some(NoWins)
  } else if has_receipt(court.invalid) {
    Some(Invalid)
  } else {
    None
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

/// A stake credential that may be registered (so it can be withdrawn from)
/// but never deregistered or delegated.
pub fn validate_publish(certificate: Certificate) -> Bool {
  when certificate is {
    RegisterCredential { .. } -> True
    _ -> False
  }
}
