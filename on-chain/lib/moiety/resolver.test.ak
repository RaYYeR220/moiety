//// Optimistic resolver: assertions, disputes, the DAO court and the
//// withdraw-0 that authorizes market resolutions. Tests named `audit_*` are
//// regressions for issues found in review: each one is the original attack,
//// refused, next to a passing control.

use aiken/collection/list
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Assets, from_asset, from_lovelace}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Redeemer, ScriptPurpose,
  Spend, Transaction,
}
use contracts_library/dao/types.{
  Draft, ProposalDatum, ProposalThresholds, ProposalTimingConfig, Voting,
} as dao
use moiety/fixtures.{
  ada, alice_key, bob_key, bond, close_time, court, court_invalid, court_no,
  court_window, court_yes, franken, key_address, liveness, mallory_key,
  market_id, market_input_for, market_output_for, market_policy, other_market_id,
  out_ref, pay_tagged, proposal_policy, range, resolve_deadline, resolver_hash,
  terms, treasury, tx, wallet_input,
}
use moiety/resolver.{
  validate_assertion, validate_authorization, validate_mint, validate_publish,
}
use moiety/types.{
  Assert, AssertionDatum, AssertionSpend, AssertionStatus, BindCourt, Dispute,
  Disputed, Finalize, ForfeitOf, Invalid, MarketDatum, NoWins, Outcome, Pending,
  Resolve, Retire, Rule, Withdraw, YesWins,
}
use moiety/utils.{derive_id, script_address}

// ## Fixtures

const deposit = 2_000_000

/// Upper bound of the asserting transaction.
const asserted_at = 1_000_100

const liveness_end = 1_100_100

/// Upper bound of the disputing transaction.
const disputed_at = 1_050_000

const poll = "poll-1"

fn assertion_seed() -> OutputReference {
  out_ref(5, 0)
}

fn assertion_id() -> ByteArray {
  derive_id(assertion_seed())
}

fn assertion_ref() -> OutputReference {
  out_ref(6, 0)
}

fn proposer() -> Address {
  key_address(alice_key)
}

fn disputer() -> Address {
  key_address(bob_key)
}

fn unpayable() -> Address {
  Address { payment_credential: VerificationKey(#"00"), stake_credential: None }
}

fn optimistic(outcome: Option<Outcome>) -> MarketDatum {
  MarketDatum { ..terms(ada, outcome), resolver: Script(resolver_hash) }
}

fn market_ref_input(outcome: Option<Outcome>) -> Input {
  market_input_for(market_id(), optimistic(outcome))
}

fn assertion(outcome: Outcome, status: AssertionStatus) -> AssertionDatum {
  AssertionDatum {
    market: market_id(),
    outcome,
    proposer: proposer(),
    bond,
    asserted_at,
    liveness_end,
    status,
  }
}

fn nft() -> Assets {
  from_asset(resolver_hash, assertion_id(), 1)
}

fn assertion_output(datum: AssertionDatum, lovelace: Int) -> Output {
  Output {
    address: script_address(resolver_hash),
    value: from_lovelace(lovelace) |> assets.merge(nft()),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn assertion_input(datum: AssertionDatum, lovelace: Int) -> Input {
  Input {
    output_reference: assertion_ref(),
    output: assertion_output(datum, lovelace),
  }
}

fn disputed(court_bound: Option<ByteArray>) -> AssertionStatus {
  Disputed { disputer: disputer(), disputed_at, court: court_bound }
}

fn data(value: Data) -> Data {
  value
}

fn redeemer(
  purpose: ScriptPurpose,
  value: Data,
) -> Pair<ScriptPurpose, Redeemer> {
  Pair(purpose, value)
}

fn spend(datum: AssertionDatum, action: AssertionSpend, t: Transaction) -> Bool {
  validate_assertion(
    market_policy,
    proposal_policy,
    court,
    datum,
    action,
    assertion_ref(),
    t,
  )
}

fn tag() -> Data {
  data(assertion_ref())
}

fn pending_yes() -> AssertionDatum {
  assertion(YesWins, Pending)
}

fn disputed_yes() -> AssertionDatum {
  assertion(YesWins, disputed(None))
}

fn ruled_yes() -> AssertionDatum {
  assertion(YesWins, disputed(Some(poll)))
}

// ## Assert

fn assert_tx(
  datum: AssertionDatum,
  lovelace: Int,
  market: MarketDatum,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [
      wallet_input(assertion_seed(), alice_key, from_lovelace(100_000_000)),
    ],
    reference_inputs: [market_input_for(market_id(), market)],
    mint: nft(),
    outputs: [assertion_output(datum, lovelace)],
    validity_range: range(close_time, asserted_at),
  }
}

fn assert(t: Transaction) -> Bool {
  validate_mint(
    market_policy,
    Assert { seed: assertion_seed(), output_index: 0 },
    resolver_hash,
    t,
  )
}

fn late_assertion(at: Int) -> AssertionDatum {
  AssertionDatum {
    ..pending_yes(),
    asserted_at: at,
    liveness_end: at + liveness,
  }
}

test assert_an_outcome_with_the_market_bond() {
  assert(assert_tx(pending_yes(), bond + deposit, optimistic(None)))
}

/// Resolution reads only the market: pausing (or even closing) Settings cannot
/// stop an assertion. The transaction carries no Settings reference at all.
test assert_needs_no_settings() {
  let t = assert_tx(pending_yes(), bond + deposit, optimistic(None))
  t.reference_inputs == [market_ref_input(None)] && assert(t)
}

/// A whale bond would price every honest disputer out.
test audit_m05_assert_fails_with_a_bond_above_the_market_bond() fail {
  let whale = AssertionDatum { ..pending_yes(), bond: 1000 * bond }
  assert(assert_tx(whale, 1000 * bond + deposit, optimistic(None)))
}

test assert_fails_below_the_market_bond() fail {
  let cheap = AssertionDatum { ..pending_yes(), bond: bond - 1 }
  assert(assert_tx(cheap, bond + deposit, optimistic(None)))
}

test assert_fails_without_locking_the_bond() fail {
  assert(assert_tx(pending_yes(), bond - 1, optimistic(None)))
}

/// Backdating would shorten everyone's window to dispute.
test assert_fails_backdated() fail {
  assert(
    assert_tx(late_assertion(asserted_at - 1), bond + deposit, optimistic(None)),
  )
}

test assert_fails_postdated() fail {
  assert(
    assert_tx(late_assertion(asserted_at + 1), bond + deposit, optimistic(None)),
  )
}

test assert_fails_with_a_short_liveness() fail {
  let short = AssertionDatum { ..pending_yes(), liveness_end: liveness_end - 1 }
  assert(assert_tx(short, bond + deposit, optimistic(None)))
}

/// An assertion that leaves no room for a court before the deadline would
/// turn any dispute into a free path to Invalid.
test audit_m07_assert_fails_without_room_for_a_court() fail {
  let at = resolve_deadline - liveness - court_window + 1
  assert(
    Transaction {
      ..assert_tx(late_assertion(at), bond + deposit, optimistic(None)),
      validity_range: range(close_time, at),
    },
  )
}

test assert_with_exactly_enough_room_for_a_court() {
  let at = resolve_deadline - liveness - court_window
  assert(
    Transaction {
      ..assert_tx(late_assertion(at), bond + deposit, optimistic(None)),
      validity_range: range(close_time, at),
    },
  )
}

test assert_fails_for_a_market_resolved_by_a_key() fail {
  assert(assert_tx(pending_yes(), bond + deposit, terms(ada, None)))
}

test assert_fails_for_a_resolved_market() fail {
  assert(assert_tx(pending_yes(), bond + deposit, optimistic(Some(NoWins))))
}

test assert_fails_before_close() fail {
  let t = assert_tx(pending_yes(), bond + deposit, optimistic(None))
  assert(
    Transaction { ..t, validity_range: range(close_time - 1, asserted_at) },
  )
}

test assert_fails_already_disputed() fail {
  assert(assert_tx(disputed_yes(), bond + deposit, optimistic(None)))
}

/// An address no output can be built to would lock the counterparty's bond.
test audit_m08_assert_fails_with_an_unpayable_proposer() fail {
  let broken = AssertionDatum { ..pending_yes(), proposer: unpayable() }
  assert(assert_tx(broken, bond + deposit, optimistic(None)))
}

test assert_fails_at_a_franken_address() fail {
  let t = assert_tx(pending_yes(), bond + deposit, optimistic(None))
  expect [out] = t.outputs
  assert(
    Transaction {
      ..t,
      outputs: [Output { ..out, address: franken(resolver_hash, mallory_key) }],
    },
  )
}

test assert_fails_with_dust_in_the_assertion() fail {
  let t = assert_tx(pending_yes(), bond + deposit, optimistic(None))
  expect [out] = t.outputs
  assert(
    Transaction {
      ..t,
      outputs: [
        Output {
          ..out,
          value: out.value |> assets.add(fixtures.usdm_policy, "junk", 1),
        },
      ],
    },
  )
}

test retire_only_burns() {
  validate_mint(
    market_policy,
    Retire,
    resolver_hash,
    Transaction { ..tx(), mint: from_asset(resolver_hash, assertion_id(), -1) },
  )
}

test retire_cannot_mint() fail {
  validate_mint(
    market_policy,
    Retire,
    resolver_hash,
    Transaction { ..tx(), mint: from_asset(resolver_hash, assertion_id(), 1) },
  )
}

// ## Dispute

fn dispute_tx(next: AssertionDatum, lovelace: Int, upper: Int) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(pending_yes(), bond + deposit)],
    reference_inputs: [market_ref_input(None)],
    outputs: [assertion_output(next, lovelace)],
    validity_range: range(asserted_at, upper),
  }
}

fn disputed_at_time(at: Int) -> AssertionDatum {
  assertion(
    YesWins,
    Disputed { disputer: disputer(), disputed_at: at, court: None },
  )
}

fn dispute(t: Transaction) -> Bool {
  spend(pending_yes(), Dispute { output_index: 0 }, t)
}

test dispute_matches_the_bond() {
  dispute(dispute_tx(disputed_yes(), 2 * bond + deposit, disputed_at))
}

/// A dispute stamped far in the future could never be bound to a court.
test audit_m01_dispute_fails_stamped_in_the_future() fail {
  dispute(
    dispute_tx(
      disputed_at_time(1_000_000_000_000_000),
      2 * bond + deposit,
      disputed_at,
    ),
  )
}

test dispute_fails_backdated() fail {
  dispute(
    dispute_tx(
      disputed_at_time(disputed_at - 1),
      2 * bond + deposit,
      disputed_at,
    ),
  )
}

test dispute_fails_after_liveness() fail {
  dispute(
    dispute_tx(
      disputed_at_time(liveness_end + 1),
      2 * bond + deposit,
      liveness_end + 1,
    ),
  )
}

test dispute_fails_without_a_matching_bond() fail {
  dispute(dispute_tx(disputed_yes(), 2 * bond + deposit - 1, disputed_at))
}

test dispute_fails_rewriting_the_claim() fail {
  let flipped = AssertionDatum { ..disputed_yes(), outcome: NoWins }
  dispute(dispute_tx(flipped, 2 * bond + deposit, disputed_at))
}

test dispute_fails_binding_a_court_at_once() fail {
  dispute(dispute_tx(ruled_yes(), 2 * bond + deposit, disputed_at))
}

/// Once the market is settled a wrong claim's bond belongs to the treasury,
/// not to a late disputer.
test dispute_fails_after_the_market_is_resolved() fail {
  let t = dispute_tx(disputed_yes(), 2 * bond + deposit, disputed_at)
  dispute(
    Transaction { ..t, reference_inputs: [market_ref_input(Some(NoWins))] },
  )
}

test audit_m08_dispute_fails_with_an_unpayable_disputer() fail {
  let broken = assertion(
    YesWins,
    Disputed { disputer: unpayable(), disputed_at, court: None },
  )
  dispute(dispute_tx(broken, 2 * bond + deposit, disputed_at))
}

test a_disputed_assertion_cannot_be_disputed_again() fail {
  let t = dispute_tx(disputed_yes(), 3 * bond + deposit, disputed_at)
  spend(
    disputed_yes(),
    Dispute { output_index: 0 },
    Transaction {
      ..t,
      inputs: [assertion_input(disputed_yes(), 2 * bond + deposit)],
    },
  )
}

// ## The court: a poll opened in the binding transaction

fn poll_datum(results: List<ByteArray>, start: Int, status) -> ProposalDatum {
  ProposalDatum {
    thresholds: ProposalThresholds {
      create: 1,
      cosign: 1,
      accept: 1,
      vote: 1,
      execute: 1,
    },
    timing_config: ProposalTimingConfig {
      draft_length: 10_000,
      voting_length: 10_000,
      tally_length: 10_000,
    },
    start_time: start,
    status,
    results,
  }
}

fn poll_output(name: ByteArray, datum: ProposalDatum) -> Output {
  Output {
    address: script_address(proposal_policy),
    value: from_lovelace(2_000_000) |> assets.add(proposal_policy, name, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn rulings() -> List<ByteArray> {
  [court_yes, court_no, court_invalid]
}

fn fresh_poll() -> ProposalDatum {
  poll_datum(rulings(), 1_060_000, Draft { cosigning_stake: 0 })
}

/// The binding transaction: it creates the poll (mints its NFT, outputs it)
/// and moves the disputed assertion to `court: Some(poll)`.
fn bind_tx(poll_out: Output) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(disputed_yes(), 2 * bond + deposit)],
    mint: from_asset(proposal_policy, poll, 1),
    outputs: [assertion_output(ruled_yes(), 2 * bond + deposit), poll_out],
  }
}

fn bind(t: Transaction) -> Bool {
  spend(disputed_yes(), BindCourt { proposal: poll, output_index: 0 }, t)
}

test bind_a_poll_opened_in_the_same_transaction() {
  bind(bind_tx(poll_output(poll, fresh_poll())))
}

/// A poll that already exists (opened for another market, or staged in
/// advance) cannot be bound: only a poll created right here can judge.
test audit_m02_bind_fails_with_an_existing_poll() fail {
  let t = bind_tx(poll_output(poll, fresh_poll()))
  expect [assertion_out, poll_out] = t.outputs
  bind(
    Transaction {
      ..t,
      mint: assets.zero,
      reference_inputs: [
        Input { output_reference: out_ref(7, 1), output: poll_out },
      ],
      outputs: [assertion_out],
    },
  )
}

/// One poll for two disputes would let one ruling settle two markets.
test audit_m02_bind_fails_for_two_disputes_at_once() fail {
  let t = bind_tx(poll_output(poll, fresh_poll()))
  let second = Input {
    ..assertion_input(disputed_yes(), 2 * bond + deposit),
    output_reference: out_ref(6, 1),
  }
  bind(Transaction { ..t, inputs: [second, ..t.inputs] })
}

test bind_fails_with_options_in_another_order() fail {
  bind(
    bind_tx(
      poll_output(
        poll,
        poll_datum(
          [court_no, court_yes, court_invalid],
          1_060_000,
          Draft { cosigning_stake: 0 },
        ),
      ),
    ),
  )
}

test bind_fails_with_a_poll_older_than_the_dispute() fail {
  bind(
    bind_tx(
      poll_output(
        poll,
        poll_datum(rulings(), disputed_at - 1, Draft { cosigning_stake: 0 }),
      ),
    ),
  )
}

test bind_fails_with_a_poll_already_voting() fail {
  bind(bind_tx(poll_output(poll, poll_datum(rulings(), 1_060_000, Voting))))
}

test bind_fails_naming_another_poll() fail {
  let t = bind_tx(poll_output(poll, fresh_poll()))
  spend(disputed_yes(), BindCourt { proposal: "other", output_index: 0 }, t)
}

test bind_fails_for_a_pending_assertion() fail {
  let t = bind_tx(poll_output(poll, fresh_poll()))
  spend(
    pending_yes(),
    BindCourt { proposal: poll, output_index: 0 },
    Transaction {
      ..t,
      inputs: [assertion_input(pending_yes(), bond + deposit)],
    },
  )
}

test bind_fails_twice() fail {
  let t = bind_tx(poll_output(poll, fresh_poll()))
  spend(
    ruled_yes(),
    BindCourt { proposal: poll, output_index: 0 },
    Transaction {
      ..t,
      inputs: [assertion_input(ruled_yes(), 2 * bond + deposit)],
    },
  )
}

// ## Finalize: undisputed past liveness

fn market_ref() -> OutputReference {
  out_ref(8, 0)
}

/// A transaction that resolves the market to `outcome` and concludes the
/// assertion, paying `paid` to `payee` under the assertion's tag.
fn conclude_tx(
  datum: AssertionDatum,
  held: Int,
  outcome: Outcome,
  payee: Address,
  paid: Int,
  lower: Int,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(datum, held), market_ref_input(None)],
    mint: from_asset(resolver_hash, assertion_id(), -1),
    outputs: [
      market_output_for(market_id(), optimistic(Some(outcome))),
      pay_tagged(payee, from_lovelace(paid), tag()),
    ],
    redeemers: [
      redeemer(Spend(market_ref()), data(Resolve { outcome, output_index: 0 })),
    ],
    validity_range: range(lower, lower + 10),
  }
}

fn finalize_tx(outcome: Outcome, payee: Address, lower: Int) -> Transaction {
  conclude_tx(
    pending_yes(),
    bond + deposit,
    outcome,
    payee,
    bond + deposit,
    lower,
  )
}

test finalize_after_liveness_returns_the_bond() {
  spend(
    pending_yes(),
    Finalize,
    finalize_tx(YesWins, proposer(), liveness_end + 1),
  )
}

test finalize_fails_at_the_end_of_liveness() fail {
  spend(pending_yes(), Finalize, finalize_tx(YesWins, proposer(), liveness_end))
}

test finalize_fails_resolving_the_market_differently() fail {
  spend(
    pending_yes(),
    Finalize,
    finalize_tx(NoWins, proposer(), liveness_end + 1),
  )
}

test finalize_fails_without_resolving_the_market() fail {
  let t = finalize_tx(YesWins, proposer(), liveness_end + 1)
  spend(pending_yes(), Finalize, Transaction { ..t, redeemers: [] })
}

test finalize_fails_paying_someone_else() fail {
  spend(
    pending_yes(),
    Finalize,
    finalize_tx(YesWins, key_address(mallory_key), liveness_end + 1),
  )
}

test finalize_fails_keeping_the_nft() fail {
  let t = finalize_tx(YesWins, proposer(), liveness_end + 1)
  spend(pending_yes(), Finalize, Transaction { ..t, mint: assets.zero })
}

test finalize_fails_for_a_disputed_assertion() fail {
  spend(
    disputed_yes(),
    Finalize,
    conclude_tx(
      disputed_yes(),
      2 * bond + deposit,
      YesWins,
      proposer(),
      2 * bond + deposit,
      liveness_end + 1,
    ),
  )
}

// ## Rule: apply the court's receipt

fn receipt_input(ruling_script: ByteArray, name: ByteArray) -> Input {
  Input {
    output_reference: out_ref(7, 2),
    output: Output {
      address: script_address(ruling_script),
      value: from_lovelace(1_500_000) |> assets.add(ruling_script, name, 1),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn rule_tx(receipt: Input, outcome: Outcome, payee: Address) -> Transaction {
  let t = conclude_tx(
    ruled_yes(),
    2 * bond + deposit,
    outcome,
    payee,
    2 * bond + deposit,
    1_500_000,
  )
  Transaction { ..t, reference_inputs: [receipt] }
}

test the_court_upholds_the_claim_and_pays_the_proposer() {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_yes, poll), YesWins, proposer()),
  )
}

test the_court_overturns_the_claim_and_pays_the_disputer() {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_no, poll), NoWins, disputer()),
  )
}

test an_invalid_ruling_pays_the_disputer() {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_invalid, poll), Invalid, disputer()),
  )
}

/// The ruling no longer depends on the poll being closed in the same
/// transaction: closing it elsewhere ("sniping") leaves the receipt behind.
test audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere() {
  let t = rule_tx(receipt_input(court_no, poll), NoWins, disputer())
  let no_poll_in_sight = !list.any(
    t.inputs,
    fn(input) {
      input.output.address.payment_credential == Script(proposal_policy)
    },
  )
  no_poll_in_sight && spend(ruled_yes(), Rule, t)
}

test rule_fails_paying_the_losing_party() fail {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_no, poll), NoWins, proposer()),
  )
}

test rule_fails_resolving_against_the_ruling() fail {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_no, poll), YesWins, disputer()),
  )
}

test rule_fails_without_a_receipt() fail {
  let t = rule_tx(receipt_input(court_no, poll), NoWins, disputer())
  spend(ruled_yes(), Rule, Transaction { ..t, reference_inputs: [] })
}

test rule_fails_with_the_receipt_of_another_poll() fail {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(receipt_input(court_no, "other"), NoWins, disputer()),
  )
}

test rule_fails_with_a_receipt_away_from_its_court() fail {
  let receipt = receipt_input(court_no, poll)
  let moved = Input {
    ..receipt,
    output: Output { ..receipt.output, address: key_address(mallory_key) },
  }
  spend(ruled_yes(), Rule, rule_tx(moved, NoWins, disputer()))
}

test rule_fails_before_a_court_is_bound() fail {
  spend(
    disputed_yes(),
    Rule,
    rule_tx(receipt_input(court_no, poll), NoWins, disputer()),
  )
}

// ## Withdraw: settled elsewhere, or never

fn withdraw_tx(
  datum: AssertionDatum,
  held: Int,
  references: List<Input>,
  payments: List<Output>,
  lower: Int,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(datum, held)],
    reference_inputs: references,
    mint: from_asset(resolver_hash, assertion_id(), -1),
    outputs: payments,
    validity_range: range(lower, lower + 10),
  }
}

fn split_refund() -> List<Output> {
  [
    pay_tagged(proposer(), from_lovelace(bond + deposit), tag()),
    pay_tagged(disputer(), from_lovelace(bond), tag()),
  ]
}

test a_right_but_late_claim_gets_its_bond_back() {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      [market_ref_input(Some(YesWins))],
      [pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
      1_300_000,
    ),
  )
}

test a_wrong_claim_forfeits_its_bond_to_the_market_treasury() {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      [market_ref_input(Some(NoWins))],
      [
        pay_tagged(
          treasury(),
          from_lovelace(bond + deposit),
          ForfeitOf { assertion: assertion_id() },
        ),
      ],
      1_300_000,
    ),
  )
}

test a_wrong_claim_cannot_reclaim_its_bond() fail {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      [market_ref_input(Some(NoWins))],
      [pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
      1_300_000,
    ),
  )
}

test a_dispute_settled_elsewhere_pays_whoever_was_right() {
  spend(
    disputed_yes(),
    Withdraw,
    withdraw_tx(
      disputed_yes(),
      2 * bond + deposit,
      [market_ref_input(Some(NoWins))],
      [pay_tagged(disputer(), from_lovelace(2 * bond + deposit), tag())],
      1_300_000,
    ),
  )
}

test an_unfinalized_claim_gets_its_bond_back_after_the_deadline() {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      [market_ref_input(None)],
      [pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
      resolve_deadline + 1,
    ),
  )
}

/// A disputer who never takes the claim to court does not get a free path
/// to Invalid: the claim keeps both bonds.
test audit_m07_a_dispute_never_taken_to_court_pays_the_proposer() {
  spend(
    disputed_yes(),
    Withdraw,
    withdraw_tx(
      disputed_yes(),
      2 * bond + deposit,
      [market_ref_input(None)],
      [pay_tagged(proposer(), from_lovelace(2 * bond + deposit), tag())],
      resolve_deadline + 1,
    ),
  )
}

test audit_m07_the_disputer_cannot_take_back_an_unused_dispute() fail {
  spend(
    disputed_yes(),
    Withdraw,
    withdraw_tx(
      disputed_yes(),
      2 * bond + deposit,
      [market_ref_input(None)],
      split_refund(),
      resolve_deadline + 1,
    ),
  )
}

test a_court_that_never_ruled_returns_each_bond() {
  spend(
    ruled_yes(),
    Withdraw,
    withdraw_tx(
      ruled_yes(),
      2 * bond + deposit,
      [market_ref_input(None)],
      split_refund(),
      resolve_deadline + 1,
    ),
  )
}

test a_ruling_nobody_applied_still_decides_the_bonds() {
  spend(
    ruled_yes(),
    Withdraw,
    withdraw_tx(
      ruled_yes(),
      2 * bond + deposit,
      [market_ref_input(None), receipt_input(court_no, poll)],
      [pay_tagged(disputer(), from_lovelace(2 * bond + deposit), tag())],
      resolve_deadline + 1,
    ),
  )
}

test a_ruling_nobody_applied_cannot_be_ignored_by_its_loser() fail {
  spend(
    ruled_yes(),
    Withdraw,
    withdraw_tx(
      ruled_yes(),
      2 * bond + deposit,
      [market_ref_input(None), receipt_input(court_no, poll)],
      split_refund(),
      resolve_deadline + 1,
    ),
  )
}

test withdraw_fails_before_the_deadline_while_unsettled() fail {
  spend(
    ruled_yes(),
    Withdraw,
    withdraw_tx(
      ruled_yes(),
      2 * bond + deposit,
      [market_ref_input(None)],
      split_refund(),
      resolve_deadline,
    ),
  )
}

test withdraw_fails_without_burning_the_nft() fail {
  let t = withdraw_tx(
    pending_yes(),
    bond + deposit,
    [market_ref_input(Some(YesWins))],
    [pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
    1_300_000,
  )
  spend(pending_yes(), Withdraw, Transaction { ..t, mint: assets.zero })
}

// ## Authorization: the withdraw-0 behind every resolution

fn authorize(t: Transaction) -> Bool {
  validate_authorization(market_policy, resolver_hash, t)
}

fn finalizing_tx() -> Transaction {
  let t = finalize_tx(YesWins, proposer(), liveness_end + 1)
  Transaction {
    ..t,
    redeemers: [redeemer(Spend(assertion_ref()), data(Finalize)), ..t.redeemers],
  }
}

test authorizes_a_market_backed_by_a_finalizing_assertion() {
  authorize(finalizing_tx())
}

test refuses_a_market_without_an_assertion() fail {
  authorize(Transaction { ..tx(), inputs: [market_ref_input(None)] })
}

test refuses_when_the_assertion_is_only_disputed() fail {
  let t = finalize_tx(YesWins, proposer(), liveness_end + 1)
  authorize(
    Transaction {
      ..t,
      redeemers: [
        redeemer(Spend(assertion_ref()), data(Dispute { output_index: 0 })),
        ..t.redeemers
      ],
    },
  )
}

/// The library's caution: one withdraw-0 satisfies every check for the
/// credential in the transaction. A second market riding along with no
/// assertion of its own must sink the whole transaction.
test refuses_a_second_market_riding_on_one_assertion() fail {
  let t = finalizing_tx()
  let stowaway = Input {
    ..market_input_for(other_market_id(), optimistic(None)),
    output_reference: out_ref(8, 1),
  }
  authorize(Transaction { ..t, inputs: [stowaway, ..t.inputs] })
}

test refuses_when_nothing_relies_on_it() fail {
  authorize(tx())
}

test refuses_a_transaction_with_only_key_resolved_markets() fail {
  authorize(
    Transaction {
      ..tx(),
      inputs: [market_input_for(market_id(), terms(ada, None))],
    },
  )
}

// ## Certificates

test the_stake_credential_can_be_registered() {
  validate_publish(
    RegisterCredential { credential: Script(resolver_hash), deposit: Never },
  )
}

test the_stake_credential_can_never_be_deregistered() fail {
  validate_publish(
    UnregisterCredential { credential: Script(resolver_hash), refund: Never },
  )
}
