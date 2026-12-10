//// Optimistic resolver: assertions, disputes, the DAO court and the
//// withdraw-0 that authorizes market resolutions.

use cardano/address.{Address, Script}
use cardano/assets.{Assets, from_asset, from_lovelace}
use cardano/certificate.{RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Redeemer, ScriptPurpose, Spend,
  Transaction,
}
use contracts_library/dao/types.{
  Draft, EndProposal, ProposalDatum, ProposalThresholds, ProposalTimingConfig,
  Voting,
} as dao
use moiety/fixtures.{
  ada, alice_key, bob_key, close_time, court, court_invalid, court_no, court_yes,
  key_address, mallory_key, market_id, market_input_for, market_output_for,
  market_policy, other_market_id, out_ref, params, proposal_policy, range,
  resolve_deadline, resolver_hash, terms, treasury, tx, wallet_input,
}
use moiety/resolver.{
  validate_assertion, validate_authorization, validate_mint, validate_publish,
}
use moiety/types.{
  Assert, AssertionDatum, AssertionSpend, AssertionStatus, BindCourt, Dispute,
  Disputed, Finalize, ForfeitOf, Invalid, MarketDatum, NoWins, Outcome, Pending,
  ProtocolParams, Resolve, Retire, Rule, Withdraw, YesWins,
}
use moiety/utils.{derive_id, script_address}

// ## Fixtures

const bond = 50_000_000

const deposit = 2_000_000

const asserted_at = 1_000_100

const liveness_end = 1_100_100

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

fn optimistic(outcome: Option<Outcome>) -> MarketDatum {
  MarketDatum { ..terms(ada, outcome), resolver: Script(resolver_hash) }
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
  Disputed { disputer: disputer(), disputed_at: 1_050_000, court: court_bound }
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
    fn() { params() },
    datum,
    action,
    assertion_ref(),
    t,
  )
}

fn tag() -> Data {
  data(assertion_ref())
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

fn assert_with(t: Transaction, p: ProtocolParams) -> Bool {
  validate_mint(
    market_policy,
    fn() { p },
    Assert { seed: assertion_seed(), output_index: 0 },
    resolver_hash,
    t,
  )
}

fn pending_yes() -> AssertionDatum {
  assertion(YesWins, Pending)
}

test assert_an_outcome_with_a_bond() {
  assert_with(
    assert_tx(pending_yes(), bond + deposit, optimistic(None)),
    params(),
  )
}

test assert_fails_while_paused() fail {
  assert_with(
    assert_tx(pending_yes(), bond + deposit, optimistic(None)),
    ProtocolParams { ..params(), paused: True },
  )
}

test assert_fails_below_the_minimum_bond() fail {
  let cheap = AssertionDatum { ..pending_yes(), bond: bond - 1 }
  assert_with(assert_tx(cheap, bond + deposit, optimistic(None)), params())
}

test assert_fails_without_locking_the_bond() fail {
  assert_with(assert_tx(pending_yes(), bond - 1, optimistic(None)), params())
}

/// Backdating the assertion would shorten everyone's window to dispute it.
test assert_fails_backdated() fail {
  let early = AssertionDatum {
    ..pending_yes(),
    asserted_at: asserted_at - 1,
    liveness_end: liveness_end - 1,
  }
  assert_with(assert_tx(early, bond + deposit, optimistic(None)), params())
}

test assert_fails_with_a_short_liveness() fail {
  let short = AssertionDatum { ..pending_yes(), liveness_end: liveness_end - 1 }
  assert_with(assert_tx(short, bond + deposit, optimistic(None)), params())
}

test assert_fails_for_a_market_resolved_by_a_key() fail {
  assert_with(
    assert_tx(pending_yes(), bond + deposit, terms(ada, None)),
    params(),
  )
}

test assert_fails_for_a_resolved_market() fail {
  assert_with(
    assert_tx(pending_yes(), bond + deposit, optimistic(Some(NoWins))),
    params(),
  )
}

test assert_fails_before_close() fail {
  let t = assert_tx(pending_yes(), bond + deposit, optimistic(None))
  assert_with(
    Transaction { ..t, validity_range: range(close_time - 1, asserted_at) },
    params(),
  )
}

test assert_fails_already_disputed() fail {
  let pre = assertion(YesWins, disputed(None))
  assert_with(assert_tx(pre, bond + deposit, optimistic(None)), params())
}

test assert_fails_when_liveness_outlasts_the_deadline() fail {
  let p = ProtocolParams { ..params(), liveness: resolve_deadline }
  let late = AssertionDatum {
    ..pending_yes(),
    liveness_end: asserted_at + resolve_deadline,
  }
  assert_with(assert_tx(late, bond + deposit, optimistic(None)), p)
}

test retire_only_burns() {
  validate_mint(
    market_policy,
    fn() { params() },
    Retire,
    resolver_hash,
    Transaction { ..tx(), mint: from_asset(resolver_hash, assertion_id(), -1) },
  )
}

test retire_cannot_mint() fail {
  validate_mint(
    market_policy,
    fn() { params() },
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
    outputs: [assertion_output(next, lovelace)],
    validity_range: range(asserted_at, upper),
  }
}

fn disputed_yes() -> AssertionDatum {
  assertion(YesWins, disputed(None))
}

test dispute_matches_the_bond() {
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(disputed_yes(), 2 * bond + deposit, 1_050_000),
  )
}

test dispute_fails_after_liveness() fail {
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(disputed_yes(), 2 * bond + deposit, liveness_end + 1),
  )
}

test dispute_fails_without_a_matching_bond() fail {
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(disputed_yes(), 2 * bond + deposit - 1, 1_050_000),
  )
}

test dispute_fails_rewriting_the_claim() fail {
  let flipped = AssertionDatum { ..disputed_yes(), outcome: NoWins }
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(flipped, 2 * bond + deposit, 1_050_000),
  )
}

test dispute_fails_binding_a_court_at_once() fail {
  let pre = assertion(YesWins, disputed(Some("poll")))
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(pre, 2 * bond + deposit, 1_050_000),
  )
}

test dispute_fails_backdated() fail {
  let early = assertion(
    YesWins,
    Disputed { disputer: disputer(), disputed_at: 1_000_000, court: None },
  )
  spend(
    pending_yes(),
    Dispute { output_index: 0 },
    dispute_tx(early, 2 * bond + deposit, 1_050_000),
  )
}

test a_disputed_assertion_cannot_be_disputed_again() fail {
  let t = dispute_tx(disputed_yes(), 3 * bond + deposit, 1_050_000)
  spend(
    disputed_yes(),
    Dispute { output_index: 0 },
    Transaction {
      ..t,
      inputs: [assertion_input(disputed_yes(), 2 * bond + deposit)],
    },
  )
}

// ## The court

const poll = "poll-1"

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

fn poll_input(name: ByteArray, datum: ProposalDatum) -> Input {
  Input {
    output_reference: out_ref(7, 1),
    output: Output {
      address: script_address(proposal_policy),
      value: from_lovelace(2_000_000) |> assets.add(proposal_policy, name, 1),
      datum: InlineDatum(datum),
      reference_script: None,
    },
  }
}

fn rulings() -> List<ByteArray> {
  [court_yes, court_no, court_invalid]
}

fn bind_tx(reference: Input) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(disputed_yes(), 2 * bond + deposit)],
    reference_inputs: [reference],
    outputs: [
      assertion_output(
        assertion(YesWins, disputed(Some(poll))),
        2 * bond + deposit,
      ),
    ],
  }
}

fn bind(t: Transaction) -> Bool {
  spend(disputed_yes(), BindCourt { proposal: poll, output_index: 0 }, t)
}

test bind_a_fresh_poll_as_the_court() {
  bind(
    bind_tx(
      poll_input(
        poll,
        poll_datum(rulings(), 1_060_000, Draft { cosigning_stake: 0 }),
      ),
    ),
  )
}

test bind_fails_with_options_in_another_order() fail {
  bind(
    bind_tx(
      poll_input(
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

/// A poll opened before the dispute could have been staged in advance.
test bind_fails_with_a_poll_older_than_the_dispute() fail {
  bind(
    bind_tx(
      poll_input(
        poll,
        poll_datum(rulings(), 1_049_999, Draft { cosigning_stake: 0 }),
      ),
    ),
  )
}

test bind_fails_with_a_poll_already_voting() fail {
  bind(bind_tx(poll_input(poll, poll_datum(rulings(), 1_060_000, Voting))))
}

test bind_fails_with_a_poll_of_another_name() fail {
  bind(
    bind_tx(
      poll_input(
        "other",
        poll_datum(rulings(), 1_060_000, Draft { cosigning_stake: 0 }),
      ),
    ),
  )
}

test bind_fails_for_a_pending_assertion() fail {
  let t = bind_tx(
    poll_input(
      poll,
      poll_datum(rulings(), 1_060_000, Draft { cosigning_stake: 0 }),
    ),
  )
  spend(
    pending_yes(),
    BindCourt { proposal: poll, output_index: 0 },
    Transaction {
      ..t,
      inputs: [assertion_input(pending_yes(), bond + deposit)],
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
    inputs: [
      assertion_input(datum, held),
      market_input_for(market_id(), optimistic(None)),
    ],
    mint: from_asset(resolver_hash, assertion_id(), -1),
    outputs: [
      market_output_for(market_id(), optimistic(Some(outcome))),
      fixtures.pay_tagged(payee, from_lovelace(paid), tag()),
    ],
    redeemers: [
      redeemer(Spend(market_ref()), data(Resolve { outcome, output_index: 0 })),
    ],
    validity_range: range(lower, lower + 10),
  }
}

test finalize_after_liveness_returns_the_bond() {
  spend(
    pending_yes(),
    Finalize,
    conclude_tx(
      pending_yes(),
      bond + deposit,
      YesWins,
      proposer(),
      bond + deposit,
      liveness_end + 1,
    ),
  )
}

test finalize_fails_at_the_end_of_liveness() fail {
  spend(
    pending_yes(),
    Finalize,
    conclude_tx(
      pending_yes(),
      bond + deposit,
      YesWins,
      proposer(),
      bond + deposit,
      liveness_end,
    ),
  )
}

test finalize_fails_resolving_the_market_differently() fail {
  spend(
    pending_yes(),
    Finalize,
    conclude_tx(
      pending_yes(),
      bond + deposit,
      NoWins,
      proposer(),
      bond + deposit,
      liveness_end + 1,
    ),
  )
}

test finalize_fails_without_resolving_the_market() fail {
  let t = conclude_tx(
    pending_yes(),
    bond + deposit,
    YesWins,
    proposer(),
    bond + deposit,
    liveness_end + 1,
  )
  spend(pending_yes(), Finalize, Transaction { ..t, redeemers: [] })
}

test finalize_fails_paying_someone_else() fail {
  spend(
    pending_yes(),
    Finalize,
    conclude_tx(
      pending_yes(),
      bond + deposit,
      YesWins,
      key_address(mallory_key),
      bond + deposit,
      liveness_end + 1,
    ),
  )
}

test finalize_fails_keeping_the_nft() fail {
  let t = conclude_tx(
    pending_yes(),
    bond + deposit,
    YesWins,
    proposer(),
    bond + deposit,
    liveness_end + 1,
  )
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

// ## Rule: the court decides

fn ruled_yes() -> AssertionDatum {
  assertion(YesWins, disputed(Some(poll)))
}

fn rule_tx(
  winner_effect: ByteArray,
  outcome: Outcome,
  payee: Address,
) -> Transaction {
  let t = conclude_tx(
    ruled_yes(),
    2 * bond + deposit,
    outcome,
    payee,
    2 * bond + deposit,
    1_200_000,
  )
  let closing = poll_input(poll, poll_datum(rulings(), 1_060_000, Voting))
  Transaction {
    ..t,
    inputs: [closing, ..t.inputs],
    redeemers: [
      redeemer(
        Spend(closing.output_reference),
        data(EndProposal { winner: Some(winner_effect) }),
      ),
      ..t.redeemers
    ],
  }
}

test the_court_upholds_the_claim_and_pays_the_proposer() {
  spend(ruled_yes(), Rule, rule_tx(court_yes, YesWins, proposer()))
}

test the_court_overturns_the_claim_and_pays_the_disputer() {
  spend(ruled_yes(), Rule, rule_tx(court_no, NoWins, disputer()))
}

test an_invalid_ruling_pays_the_disputer() {
  spend(ruled_yes(), Rule, rule_tx(court_invalid, Invalid, disputer()))
}

test rule_fails_paying_the_losing_party() fail {
  spend(ruled_yes(), Rule, rule_tx(court_no, NoWins, proposer()))
}

test rule_fails_resolving_against_the_ruling() fail {
  spend(ruled_yes(), Rule, rule_tx(court_no, YesWins, disputer()))
}

test rule_fails_for_an_effect_outside_the_court() fail {
  spend(
    ruled_yes(),
    Rule,
    rule_tx(
      #"00000000000000000000000000000000000000000000000000000000",
      NoWins,
      disputer(),
    ),
  )
}

test rule_fails_with_another_poll_than_the_bound_one() fail {
  let t = rule_tx(court_no, NoWins, disputer())
  let other = poll_input("other", poll_datum(rulings(), 1_060_000, Voting))
  expect [_, ..rest] = t.inputs
  expect [_, ..others] = t.redeemers
  spend(
    ruled_yes(),
    Rule,
    Transaction {
      ..t,
      inputs: [other, ..rest],
      redeemers: [
        redeemer(
          Spend(other.output_reference),
          data(EndProposal { winner: Some(court_no) }),
        ),
        ..others
      ],
    },
  )
}

test rule_fails_before_a_court_is_bound() fail {
  let t = rule_tx(court_no, NoWins, disputer())
  spend(assertion(YesWins, disputed(None)), Rule, t)
}

// ## Withdraw: settled elsewhere, or never

fn withdraw_tx(
  datum: AssertionDatum,
  held: Int,
  market: MarketDatum,
  payments: List<Output>,
  lower: Int,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [assertion_input(datum, held)],
    reference_inputs: [market_input_for(market_id(), market)],
    mint: from_asset(resolver_hash, assertion_id(), -1),
    outputs: payments,
    validity_range: range(lower, lower + 10),
  }
}

test a_right_but_late_claim_gets_its_bond_back() {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      optimistic(Some(YesWins)),
      [fixtures.pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
      1_300_000,
    ),
  )
}

test a_wrong_claim_forfeits_its_bond_to_the_treasury() {
  spend(
    pending_yes(),
    Withdraw,
    withdraw_tx(
      pending_yes(),
      bond + deposit,
      optimistic(Some(NoWins)),
      [
        fixtures.pay_tagged(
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
      optimistic(Some(NoWins)),
      [fixtures.pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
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
      optimistic(Some(NoWins)),
      [
        fixtures.pay_tagged(
          disputer(),
          from_lovelace(2 * bond + deposit),
          tag(),
        ),
      ],
      1_300_000,
    ),
  )
}

test after_the_deadline_each_side_takes_back_its_own_bond() {
  spend(
    disputed_yes(),
    Withdraw,
    withdraw_tx(
      disputed_yes(),
      2 * bond + deposit,
      optimistic(None),
      [
        fixtures.pay_tagged(proposer(), from_lovelace(bond + deposit), tag()),
        fixtures.pay_tagged(disputer(), from_lovelace(bond), tag()),
      ],
      resolve_deadline + 1,
    ),
  )
}

test withdraw_fails_before_the_deadline_while_unsettled() fail {
  spend(
    disputed_yes(),
    Withdraw,
    withdraw_tx(
      disputed_yes(),
      2 * bond + deposit,
      optimistic(None),
      [
        fixtures.pay_tagged(proposer(), from_lovelace(bond + deposit), tag()),
        fixtures.pay_tagged(disputer(), from_lovelace(bond), tag()),
      ],
      resolve_deadline,
    ),
  )
}

test withdraw_fails_without_burning_the_nft() fail {
  let t = withdraw_tx(
    pending_yes(),
    bond + deposit,
    optimistic(Some(YesWins)),
    [fixtures.pay_tagged(proposer(), from_lovelace(bond + deposit), tag())],
    1_300_000,
  )
  spend(pending_yes(), Withdraw, Transaction { ..t, mint: assets.zero })
}

// ## Authorization: the withdraw-0 behind every resolution

fn authorize(t: Transaction) -> Bool {
  validate_authorization(market_policy, resolver_hash, t)
}

test authorizes_a_market_backed_by_a_finalizing_assertion() {
  let t = conclude_tx(
    pending_yes(),
    bond + deposit,
    YesWins,
    proposer(),
    bond + deposit,
    liveness_end + 1,
  )
  authorize(
    Transaction {
      ..t,
      redeemers: [
        redeemer(Spend(assertion_ref()), data(Finalize)),
        ..t.redeemers
      ],
    },
  )
}

test refuses_a_market_without_an_assertion() fail {
  authorize(
    Transaction {
      ..tx(),
      inputs: [market_input_for(market_id(), optimistic(None))],
    },
  )
}

test refuses_when_the_assertion_is_only_disputed() fail {
  let t = conclude_tx(
    pending_yes(),
    bond + deposit,
    YesWins,
    proposer(),
    bond + deposit,
    liveness_end + 1,
  )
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
  let t = conclude_tx(
    pending_yes(),
    bond + deposit,
    YesWins,
    proposer(),
    bond + deposit,
    liveness_end + 1,
  )
  let stowaway = Input {
    ..market_input_for(other_market_id(), optimistic(None)),
    output_reference: out_ref(8, 1),
  }
  authorize(
    Transaction {
      ..t,
      inputs: [stowaway, ..t.inputs],
      redeemers: [
        redeemer(Spend(assertion_ref()), data(Finalize)),
        ..t.redeemers
      ],
    },
  )
}

test refuses_when_nothing_relies_on_it() fail {
  authorize(tx())
}

test markets_resolved_by_keys_are_not_its_business() fail {
  // Only a key-resolved market in the transaction: nothing to authorize.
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
