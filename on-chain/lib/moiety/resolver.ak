//// Resolver: optimistic outcome reporting with a DAO court.
////
//// A market that names this script as its resolver is resolved in one of two
//// ways. Anyone may assert an outcome by locking the market's bond; if nobody
//// disputes it before its liveness window ends, it stands and anyone can
//// finalize it. Disputing locks the same bond and opens the court in the same
//// transaction: a contracts-library DAO poll whose three options are the
//// three court ruling scripts. When the poll closes, its winning ruling script
//// mints a permanent receipt named after the poll; anyone then applies that
//// ruling. The side the ruling agrees with takes both bonds.
////
//// Opening a poll needs DAO stake. So that any watcher can dispute, the
//// protocol holds a court seat: a DAO stake position owned by this script.
//// This script's withdraw-0 lets the seat do exactly two things: open the
//// poll of the one dispute in the same transaction, or take a deposit (which
//// also prunes its expired locks).
////
//// A plain ada UTxO sent to this script can be spent only to create a new
//// seat named after it (`OpenSeat`).
////
//// Every parameter comes from the market itself (bond, liveness, court
//// window, treasury), so Settings has no say over a live market's
//// resolution.
////
//// Following the library's caution on script authorizers, the withdraw-0
//// inspects every action that relies on it in the transaction: every market
//// resolution naming this resolver and every use of the seat.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Spend, Transaction,
}
use contracts_library/dao/types.{
  CreateProposal, Deposit, Draft, ProposalDatum, StakePositionDatum,
  StakeRedeemer,
} as dao
use contracts_library/dao/utils.{token_name_from_ref} as dao_utils
use moiety/types.{
  Assert, AssertionDatum, AssertionSpend, CourtEffects, Dispute, Disputed,
  Finalize, ForfeitOf, Invalid, MarketDatum, MarketId, MarketSpend, NoWins,
  OpenSeat, Outcome, Pending, Resolve, ResolverMint, Retire, Rule, Withdraw,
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
    Dispute { proposal, output_index } -> {
      expect Pending = datum.status
      expect Some((next_datum, next_value)) = continuation(
        tx.outputs,
        output_index,
        own_input,
      )
      expect Disputed { disputer, disputed_at, court: bound } = next_datum.status
      let terms = find_market(tx.reference_inputs, market_policy, datum.market)
      // The court is opened right here: its poll is minted in this very
      // transaction, and this is the only assertion in it, so one poll can
      // only ever judge one dispute.
      expect assets.quantity_of(tx.mint, proposal_policy, proposal) == 1
      expect [_] = inputs_at(tx.inputs, own_policy)
      let poll = new_poll(tx.outputs, proposal_policy, proposal)
      expect Draft { .. } = poll.status
      let timing = poll.timing_config
      let court_end = poll.start_time + timing.draft_length + timing.voting_length + timing.tally_length
      and {
        // A settled market has nothing left to dispute.
        terms.outcome == None,
        ends_by(tx.validity_range, datum.liveness_end),
        disputed_at == upper_end(tx.validity_range),
        well_formed_address(disputer),
        bound == proposal,
        next_datum == AssertionDatum { ..datum, status: next_datum.status },
        assets.lovelace_of(next_value) >= held + datum.bond,
        // The poll's options are exactly the three rulings, in order.
        poll.results == [court.yes_wins, court.no_wins, court.invalid],
        poll.start_time == disputed_at,
        // The court rules with a liveness window still left to apply it
        // before the market's deadline.
        court_end + terms.liveness <= terms.resolve_deadline,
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
      expect Disputed { disputer, court: proposal, .. } = datum.status
      expect Some(ruling) = receipt_ruling(tx.reference_inputs, court, proposal)
      and {
        retired,
        resolved_to(tx, market_policy, datum.market) == Some(ruling),
        decided(
          tx,
          datum,
          disputer,
          ruling,
          terms_treasury(tx, market_policy, datum),
          held,
          id,
          tag,
        ),
      }
    }

    // Seats are opened from plain UTxOs, never from an assertion.
    OpenSeat -> False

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
                decided(
                  tx,
                  datum,
                  disputer,
                  outcome,
                  terms.treasury,
                  held,
                  id,
                  tag,
                )
            }
          // Never settled by the deadline.
          None -> and {
              starts_after(tx.validity_range, terms.resolve_deadline),
              when datum.status is {
                // Nobody finalized an undisputed claim: its bond goes home.
                Pending ->
                  paid_with_tag(tx.outputs, datum.proposer, tag) >= held
                Disputed { disputer, court: proposal, .. } ->
                  when receipt_ruling(tx.reference_inputs, court, proposal) is {
                    // The court ruled but nobody applied it in time: the
                    // ruling still decides who was right.
                    Some(ruling) ->
                      decided(
                        tx,
                        datum,
                        disputer,
                        ruling,
                        terms.treasury,
                        held,
                        id,
                        tag,
                      )
                    // No receipt shown. Receipts are permanent, so a ruling
                    // that exists can be shown until the claim deadline;
                    // only after it do both sides take their own bond back.
                    None -> and {
                        starts_after(tx.validity_range, terms.claim_deadline),
                        if disputer == datum.proposer {
                          paid_with_tag(tx.outputs, disputer, tag) >= held
                        } else {
                          and {
                            paid_with_tag(tx.outputs, disputer, tag) >= datum.bond,
                            paid_with_tag(tx.outputs, datum.proposer, tag) >= held - datum.bond,
                          }
                        },
                      }
                  }
              },
            }
        },
      }
    }
  }
}

/// A dispute decided by a ruling or by the market's outcome: the side the
/// truth agrees with gets its own bond back plus half of the other side's;
/// the other half goes to the treasury. Losing a dispute always costs half a
/// bond, so disputing one's own false claim buys nothing.
fn decided(
  tx: Transaction,
  datum: AssertionDatum,
  disputer: Address,
  outcome: Outcome,
  treasury: Address,
  held: Int,
  id: ByteArray,
  tag: Data,
) -> Bool {
  let slashed = datum.bond / 2
  let receipt: Data = ForfeitOf { assertion: id }
  and {
    paid_with_tag(tx.outputs, winner(datum, disputer, outcome), tag) >= held - slashed,
    paid_with_tag(tx.outputs, treasury, receipt) >= slashed,
  }
}

/// The treasury of the market being resolved in this transaction (the market
/// UTxO is an input there, not a reference input).
fn terms_treasury(
  tx: Transaction,
  market_policy: PolicyId,
  datum: AssertionDatum,
) -> Address {
  expect Some(input) = list.find(
    tx.inputs,
    fn(input) {
      input.output.address.payment_credential == Script(market_policy) && assets.quantity_of(
        input.output.value,
        market_policy,
        datum.market,
      ) == 1
    },
  )
  expect InlineDatum(raw) = input.output.datum
  expect terms: MarketDatum = raw
  terms.treasury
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

/// Number of locks after which anyone may prune the seat with a deposit.
pub const seat_prune_threshold = 16

// ## Court seats

/// Spending a plain ada UTxO at the resolver address: allowed only to create
/// a court seat, the DAO stake position named after this very UTxO (the
/// DAO's stake policy makes its owner this script, with no delegatee and no
/// locks).
pub fn validate_open_seat(
  stake_policy: PolicyId,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )
  and {
    assets.without_lovelace(own_input.output.value) == assets.zero,
    assets.quantity_of(tx.mint, stake_policy, token_name_from_ref(own_ref)) == 1,
  }
}

// ## Authorization (withdraw-0)

/// Approves the transaction only if everything in it that relies on this
/// script is legitimate:
///
/// - every market resolved in it that names this resolver is backed by one of
///   its assertions finalizing or being ruled on in the same transaction;
/// - every use of the court seat (a DAO stake position owned by this script)
///   is either a deposit, or the opening of exactly the poll that the single
///   dispute of this transaction binds.
///
/// A transaction with neither is refused.
pub fn validate_authorization(
  market_policy: PolicyId,
  stake_policy: PolicyId,
  own_hash: ScriptHash,
  tx: Transaction,
) -> Bool {
  let relying = markets_relying(market_policy, own_hash, tx)
  let seat = seat_inputs(stake_policy, own_hash, tx)
  let assertion_actions = list.filter_map(
    inputs_at(tx.inputs, own_hash),
    fn(input) {
      expect Some(raw) = redeemer_of(tx, Spend(input.output_reference))
      expect action: AssertionSpend = raw
      expect InlineDatum(datum_raw) = input.output.datum
      expect assertion: AssertionDatum = datum_raw
      Some((assertion.market, action))
    },
  )
  let markets_ok = list.all(
    relying,
    fn(market) {
      list.any(
        assertion_actions,
        fn(pair) {
          let (m, action) = pair
          m == market && when action is {
            Finalize | Rule -> True
            _ -> False
          }
        },
      )
    },
  )
  let seat_ok = list.all(
    seat,
    fn(seat_use) {
      let (seat_ref, action, locks) = seat_use
      when action is {
        // A deposit prunes the seat's expired locks. It is only allowed once
        // enough locks have piled up, so nobody can churn the seat's UTxO
        // block after block to stall the disputes built on it.
        Deposit -> locks >= seat_prune_threshold
        CreateProposal ->
          // The poll this seat opens is named after the seat's input, and
          // it must be the poll of the one dispute in this transaction.
          when assertion_actions is {
            [(_, Dispute { proposal, .. })] ->
              proposal == token_name_from_ref(seat_ref)
            _ -> False
          }
        _ -> False
      }
    },
  )
  and {
    relying != [] || seat != [],
    markets_ok,
    seat_ok,
  }
}

/// Ids of the markets spent in the transaction that name this resolver.
fn markets_relying(
  market_policy: PolicyId,
  own_hash: ScriptHash,
  tx: Transaction,
) -> List<MarketId> {
  list.filter_map(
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
}

/// The court seat's stake positions spent in the transaction, with how.
fn seat_inputs(
  stake_policy: PolicyId,
  own_hash: ScriptHash,
  tx: Transaction,
) -> List<(OutputReference, StakeRedeemer, Int)> {
  list.filter_map(
    tx.inputs,
    fn(input) {
      if input.output.address.payment_credential == Script(stake_policy) {
        expect InlineDatum(raw) = input.output.datum
        expect position: StakePositionDatum = raw
        if position.owner == Script(own_hash) {
          expect Some(redeemer) = redeemer_of(tx, Spend(input.output_reference))
          expect action: StakeRedeemer = redeemer
          Some((input.output_reference, action, list.length(position.locks)))
        } else {
          None
        }
      } else {
        None
      }
    },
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
