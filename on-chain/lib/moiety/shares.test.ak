//// Shares: complete sets, redemptions, refunds and sweeps. The properties at
//// the end check the solvency rule against the real policy with generated
//// amounts: a market's vaults can never be drained for more than its shares
//// are worth.

use aiken/builtin
use aiken/fuzz
use aiken/interval
use cardano/assets.{Assets, from_asset, from_lovelace}
use cardano/transaction.{Input, Mint, Output, Transaction}
use moiety/fixtures.{
  ada, claim_deadline, close_time, fee_bps, franken, mallory_key, market_id,
  market_input, market_input_for, market_policy, other_market_id, out_ref,
  params, range, resolve_deadline, settings_input, settings_name,
  settings_policy, shares_policy, terms, treasury, tx, unit, usdm, usdm_policy,
  vault_input, vault_output,
}
use moiety/shares.{validate_settle, validate_vault}
use moiety/types.{
  Invalid, MarketDatum, NoWins, Outcome, ProtocolParams, Release, Settle, Sweep,
  SweepOf, VaultDatum, Yes, YesWins,
}
use moiety/utils.{share_name}

// ## Builders

fn shares_of(market: ByteArray, yes: Int, no: Int) -> Assets {
  from_asset(shares_policy, share_name(Yes, market), yes)
    |> assets.add(shares_policy, share_name(types.No, market), no)
}

fn ada_vault(index: Int, lovelace: Int) -> Input {
  vault_input(index, market_id(), from_lovelace(lovelace))
}

fn ada_vault_out(lovelace: Int) -> Output {
  vault_output(market_id(), from_lovelace(lovelace))
}

/// A settlement of one market: shares minted (`yes`, `no`), vaults spent and
/// recreated, within `range`.
fn settle_tx(
  datum: MarketDatum,
  yes: Int,
  no: Int,
  vaults_in: List<Input>,
  vaults_out: List<Output>,
  lower: Int,
  upper: Int,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: vaults_in,
    reference_inputs: [market_input(datum), settings_input(params())],
    mint: shares_of(market_id(), yes, no),
    outputs: vaults_out,
    validity_range: range(lower, upper),
  }
}

fn settle(t: Transaction) -> Bool {
  validate_settle(
    market_policy,
    settings_policy,
    settings_name,
    Settle { markets: [market_id()] },
    shares_policy,
    t,
  )
}

fn open() -> MarketDatum {
  terms(ada, None)
}

fn resolved(outcome: Outcome) -> MarketDatum {
  terms(ada, Some(outcome))
}

/// The most a burn of (`yes`, `no`) shares may take out of the vaults.
fn allowed(outcome: Outcome, yes: Int, no: Int) -> Int {
  when outcome is {
    YesWins -> yes * unit - yes * unit * fee_bps / 10000
    NoWins -> no * unit - no * unit * fee_bps / 10000
    // Refunds carry no fee: a complete set is still worth one unit.
    Invalid -> ( yes + no ) * unit / 2
  }
}

// ## Minting complete sets

test mint_complete_sets() {
  settle(settle_tx(open(), 3, 3, [], [ada_vault_out(3 * unit)], 0, close_time))
}

test mint_into_several_vault_shards() {
  settle(
    settle_tx(
      open(),
      3,
      3,
      [],
      [ada_vault_out(unit), ada_vault_out(2 * unit)],
      0,
      close_time,
    ),
  )
}

test mint_on_top_of_an_existing_vault() {
  settle(
    settle_tx(
      open(),
      2,
      2,
      [ada_vault(0, 5 * unit)],
      [ada_vault_out(7 * unit)],
      0,
      close_time,
    ),
  )
}

/// Position fabrication: a lone YES share would be backed by nothing.
test mint_fails_for_yes_only() fail {
  settle(settle_tx(open(), 3, 0, [], [ada_vault_out(3 * unit)], 0, close_time))
}

test mint_fails_unbalanced() fail {
  settle(settle_tx(open(), 3, 2, [], [ada_vault_out(3 * unit)], 0, close_time))
}

test mint_fails_undercollateralised() fail {
  settle(
    settle_tx(open(), 3, 3, [], [ada_vault_out(3 * unit - 1)], 0, close_time),
  )
}

test mint_fails_after_close() fail {
  settle(settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time + 1))
}

test mint_fails_with_an_unbounded_range() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(Transaction { ..t, validity_range: interval.everything })
}

test mint_fails_while_paused() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(
    Transaction {
      ..t,
      reference_inputs: [
        market_input(open()),
        settings_input(ProtocolParams { ..params(), paused: True }),
      ],
    },
  )
}

test mint_fails_without_settings() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(Transaction { ..t, reference_inputs: [market_input(open())] })
}

test mint_fails_after_resolution() fail {
  settle(
    settle_tx(
      resolved(YesWins),
      1,
      1,
      [],
      [ada_vault_out(unit)],
      close_time,
      close_time + 10,
    ),
  )
}

test mint_fails_without_the_market_reference() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(Transaction { ..t, reference_inputs: [settings_input(params())] })
}

/// Collateral parked at a franken vault (someone else's stake credential)
/// would earn rewards for the attacker.
test mint_fails_into_a_franken_vault() fail {
  let out = Output {
    ..ada_vault_out(unit),
    address: franken(shares_policy, mallory_key),
  }
  settle(settle_tx(open(), 1, 1, [], [out], 0, close_time))
}

/// Dust in a vault would make every later spend more expensive.
test mint_fails_into_a_vault_with_dust() fail {
  let out = Output {
    ..ada_vault_out(unit),
    value: from_lovelace(unit) |> assets.add(usdm_policy, "junk", 60),
  }
  settle(settle_tx(open(), 1, 1, [], [out], 0, close_time))
}

test mint_fails_listing_no_market() fail {
  validate_settle(
    market_policy,
    settings_policy,
    settings_name,
    Settle { markets: [] },
    shares_policy,
    settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time),
  )
}

/// Listing a market twice would count one vault twice.
test mint_fails_listing_a_market_twice() fail {
  validate_settle(
    market_policy,
    settings_policy,
    settings_name,
    Settle { markets: [market_id(), market_id()] },
    shares_policy,
    settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time),
  )
}

test mint_fails_for_an_unlisted_market() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(
    Transaction {
      ..t,
      mint: t.mint |> assets.merge(shares_of(other_market_id(), 1, 1)),
    },
  )
}

test mint_fails_with_a_foreign_token_name() fail {
  let t = settle_tx(open(), 1, 1, [], [ada_vault_out(unit)], 0, close_time)
  settle(Transaction { ..t, mint: t.mint |> assets.add(shares_policy, "x", 1) })
}

// ## Burning complete sets (any time, never paused)

test burn_complete_sets_before_close() {
  settle(
    settle_tx(
      open(),
      -2,
      -2,
      [ada_vault(0, 5 * unit)],
      [ada_vault_out(3 * unit)],
      0,
      close_time,
    ),
  )
}

test burn_complete_sets_without_a_settings_reference() {
  let t = settle_tx(
    open(),
    -2,
    -2,
    [ada_vault(0, 2 * unit)],
    [],
    close_time,
    close_time + 10,
  )
  settle(Transaction { ..t, reference_inputs: [market_input(open())] })
}

test burn_fails_taking_more_than_a_unit_per_set() fail {
  settle(
    settle_tx(
      open(),
      -2,
      -2,
      [ada_vault(0, 5 * unit)],
      [ada_vault_out(3 * unit - 1)],
      0,
      close_time,
    ),
  )
}

test burn_fails_for_one_side_before_resolution() fail {
  settle(
    settle_tx(
      open(),
      -1,
      0,
      [ada_vault(0, 5 * unit)],
      [ada_vault_out(4 * unit)],
      close_time,
      close_time + 10,
    ),
  )
}

// ## Redemption after resolution

test redeem_winners_minus_fee() {
  let take = allowed(YesWins, 4, 0)
  settle(
    settle_tx(
      resolved(YesWins),
      -4,
      0,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - take)],
      close_time,
      close_time + 10,
    ),
  )
}

test redeem_needs_no_settings_reference() {
  let take = allowed(NoWins, 0, 2)
  let t = settle_tx(
    resolved(NoWins),
    0,
    -2,
    [ada_vault(0, 2 * unit)],
    [ada_vault_out(2 * unit - take)],
    close_time,
    close_time + 10,
  )
  settle(
    Transaction { ..t, reference_inputs: [market_input(resolved(NoWins))] },
  )
}

test redeem_fails_skipping_the_fee() fail {
  let take = allowed(YesWins, 4, 0)
  settle(
    settle_tx(
      resolved(YesWins),
      -4,
      0,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - take - 1)],
      close_time,
      close_time + 10,
    ),
  )
}

test losers_burn_for_nothing() {
  settle(
    settle_tx(
      resolved(YesWins),
      0,
      -7,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit)],
      close_time,
      close_time + 10,
    ),
  )
}

test losers_cannot_take_collateral() fail {
  settle(
    settle_tx(
      resolved(YesWins),
      0,
      -7,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - 1)],
      close_time,
      close_time + 10,
    ),
  )
}

test redeem_fails_minting_after_resolution_to_pay_out() fail {
  settle(
    settle_tx(
      resolved(YesWins),
      1,
      -1,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(9 * unit)],
      close_time,
      close_time + 10,
    ),
  )
}

test invalid_refunds_half_a_unit_per_share() {
  let take = allowed(Invalid, 3, 1)
  settle(
    settle_tx(
      resolved(Invalid),
      -3,
      -1,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - take)],
      close_time,
      close_time + 10,
    ),
  )
}

// ## Timeout: unresolved past the deadline is Invalid

test timeout_refunds_after_the_deadline() {
  let take = allowed(Invalid, 1, 0)
  settle(
    settle_tx(
      open(),
      -1,
      0,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - take)],
      resolve_deadline + 1,
      resolve_deadline + 100,
    ),
  )
}

/// A range that only reaches past the deadline must not unlock refunds: the
/// resolver may still be acting inside the window.
test timeout_fails_when_the_range_starts_before_the_deadline() fail {
  let take = allowed(Invalid, 1, 0)
  settle(
    settle_tx(
      open(),
      -1,
      0,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(10 * unit - take)],
      resolve_deadline,
      resolve_deadline + 100,
    ),
  )
}

/// The same complete set is worth one unit before the deadline and after a
/// timeout alike: refunds carry no fee.
test a_complete_set_refunds_one_unit_after_a_timeout() {
  settle(
    settle_tx(
      open(),
      -3,
      -3,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(7 * unit)],
      resolve_deadline + 1,
      resolve_deadline + 100,
    ),
  )
}

test invalid_refunds_cannot_exceed_half_a_unit() fail {
  settle(
    settle_tx(
      resolved(Invalid),
      -3,
      -1,
      [ada_vault(0, 10 * unit)],
      [ada_vault_out(8 * unit - 1)],
      close_time,
      close_time + 10,
    ),
  )
}

// ## Two markets in one transaction

fn two_market_tx(
  vaults_in: List<Input>,
  vaults_out: List<Output>,
  mint: Assets,
) -> Transaction {
  Transaction {
    ..tx(),
    inputs: vaults_in,
    reference_inputs: [
      market_input(resolved(YesWins)),
      market_input_for(other_market_id(), resolved(NoWins)),
    ],
    mint,
    outputs: vaults_out,
    validity_range: range(close_time, close_time + 10),
  }
}

fn settle_two(t: Transaction) -> Bool {
  let a = market_id()
  let b = other_market_id()
  let markets = if builtin.less_than_bytearray(a, b) {
    [a, b]
  } else {
    [b, a]
  }
  validate_settle(
    market_policy,
    settings_policy,
    settings_name,
    Settle { markets },
    shares_policy,
    t,
  )
}

test two_markets_settle_independently() {
  let take_a = allowed(YesWins, 2, 0)
  let take_b = allowed(NoWins, 0, 1)
  two_market_tx(
    [
      ada_vault(0, 5 * unit),
      vault_input(1, other_market_id(), from_lovelace(5 * unit)),
    ],
    [
      ada_vault_out(5 * unit - take_a),
      vault_output(other_market_id(), from_lovelace(5 * unit - take_b)),
    ],
    shares_of(market_id(), -2, 0)
      |> assets.merge(shares_of(other_market_id(), 0, -1)),
  )
    |> settle_two
}

/// Cross-market double satisfaction: winners of market A paid out of market
/// B's vault.
test winners_of_one_market_cannot_drain_another() fail {
  let take_a = allowed(YesWins, 2, 0)
  two_market_tx(
    [vault_input(1, other_market_id(), from_lovelace(5 * unit))],
    [vault_output(other_market_id(), from_lovelace(5 * unit - take_a))],
    shares_of(market_id(), -2, 0)
      |> assets.merge(shares_of(other_market_id(), 0, 0)),
  )
    |> settle_two
}

// ## Token collateral

fn usdm_vault(index: Int, amount: Int, lovelace: Int) -> Input {
  vault_input(
    index,
    market_id(),
    from_lovelace(lovelace) |> assets.add(usdm_policy, "USDM", amount),
  )
}

fn usdm_vault_out(amount: Int, lovelace: Int) -> Output {
  vault_output(
    market_id(),
    from_lovelace(lovelace) |> assets.add(usdm_policy, "USDM", amount),
  )
}

test usdm_market_mints_and_redeems() {
  let mint = settle_tx(
    terms(usdm, None),
    2,
    2,
    [],
    [usdm_vault_out(2 * unit, 2_000_000)],
    0,
    close_time,
  )
  let take = allowed(YesWins, 2, 0)
  let redeem = settle_tx(
    terms(usdm, Some(YesWins)),
    -2,
    0,
    [usdm_vault(0, 2 * unit, 2_000_000)],
    [usdm_vault_out(2 * unit - take, 2_000_000)],
    close_time,
    close_time + 10,
  )
  settle(mint) && settle(redeem)
}

/// In a token-collateral market the vault ada is a min-UTxO deposit, never
/// part of a payout.
test usdm_vault_ada_cannot_leave_through_settlement() fail {
  let take = allowed(YesWins, 2, 0)
  settle(
    settle_tx(
      terms(usdm, Some(YesWins)),
      -2,
      0,
      [usdm_vault(0, 2 * unit, 5_000_000)],
      [usdm_vault_out(2 * unit - take, 2_000_000)],
      close_time,
      close_time + 10,
    ),
  )
}

// ## Vault spending

fn settle_redeemer(markets: List<ByteArray>) -> Data {
  let redeemer: Data = Settle { markets }
  redeemer
}

fn vault_spend(datum_market: ByteArray, redeemer, t: Transaction, index: Int) {
  validate_vault(
    market_policy,
    VaultDatum { market: datum_market },
    redeemer,
    out_ref(3, index),
    t,
  )
}

test vault_releases_when_its_market_is_settled() {
  let t = settle_tx(
    open(),
    -1,
    -1,
    [ada_vault(0, 2 * unit)],
    [ada_vault_out(unit)],
    0,
    close_time,
  )
  vault_spend(
    market_id(),
    Release,
    Transaction {
      ..t,
      redeemers: [Pair(Mint(shares_policy), settle_redeemer([market_id()]))],
    },
    0,
  )
}

test vault_refuses_release_when_its_market_is_not_listed() fail {
  let t = settle_tx(
    open(),
    -1,
    -1,
    [ada_vault(0, 2 * unit)],
    [ada_vault_out(unit)],
    0,
    close_time,
  )
  vault_spend(
    market_id(),
    Release,
    Transaction {
      ..t,
      redeemers: [
        Pair(Mint(shares_policy), settle_redeemer([other_market_id()])),
      ],
    },
    0,
  )
}

test vault_refuses_release_without_the_policy() fail {
  vault_spend(
    market_id(),
    Release,
    Transaction { ..tx(), inputs: [ada_vault(0, 2 * unit)] },
    0,
  )
}

fn sweep_tx(paid: Int, lower: Int) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [ada_vault(0, 3 * unit), ada_vault(1, 2 * unit)],
    reference_inputs: [
      market_input(resolved(YesWins)),
      settings_input(params()),
    ],
    outputs: [
      fixtures.pay_tagged(
        treasury(),
        from_lovelace(paid),
        SweepOf { market: market_id() },
      ),
    ],
    validity_range: range(lower, lower + 10),
  }
}

test sweep_after_the_claim_deadline() {
  vault_spend(market_id(), Sweep, sweep_tx(5 * unit, claim_deadline + 1), 0)
}

test sweep_fails_before_the_claim_deadline() fail {
  vault_spend(market_id(), Sweep, sweep_tx(5 * unit, claim_deadline), 0)
}

test sweep_fails_paying_the_treasury_short() fail {
  vault_spend(market_id(), Sweep, sweep_tx(5 * unit - 1, claim_deadline + 1), 0)
}

test sweep_fails_alongside_a_settlement() fail {
  let t = sweep_tx(5 * unit, claim_deadline + 1)
  vault_spend(
    market_id(),
    Sweep,
    Transaction { ..t, mint: shares_of(market_id(), -1, 0) },
    0,
  )
}

test a_vault_with_a_hashed_datum_is_not_a_vault() fail {
  let input = ada_vault(0, 2 * unit)
  let hashed = Input {
    ..input,
    output: Output {
      ..input.output,
      datum: transaction.DatumHash(
        #"0000000000000000000000000000000000000000000000000000000000000000",
      ),
    },
  }
  let t = settle_tx(
    open(),
    -1,
    -1,
    [hashed],
    [ada_vault_out(unit)],
    0,
    close_time,
  )
  vault_spend(
    market_id(),
    Release,
    Transaction {
      ..t,
      redeemers: [Pair(Mint(shares_policy), settle_redeemer([market_id()]))],
    },
    0,
  )
}

test sweep_pays_the_market_treasury_even_without_settings() {
  let t = sweep_tx(5 * unit, claim_deadline + 1)
  vault_spend(
    market_id(),
    Sweep,
    Transaction { ..t, reference_inputs: [market_input(resolved(YesWins))] },
    0,
  )
}

// ## Properties

fn mint_scenario() -> Fuzzer<(Int, Int)> {
  fuzz.int_between(1, 1_000)
    |> fuzz.and_then(
        fn(sets) {
          fuzz.int_between(-2 * unit, 2 * unit)
            |> fuzz.map(fn(slack) { (sets, slack) })
        },
      )
}

/// Minting `sets` complete sets is accepted exactly when the vaults receive
/// at least `sets` units.
test prop_mint_needs_full_collateral((sets, slack) via mint_scenario()) {
  let deposit = sets * unit + slack
  fuzz.label_if(@"under-collateralised", slack < 0)
  let t = settle_tx(
    open(),
    sets,
    sets,
    [],
    [ada_vault_out(deposit)],
    0,
    close_time,
  )
  if slack >= 0 {
    settle(t)
  } else {
    !settle(t)
  }
}

fn outcome_fuzzer() -> Fuzzer<Outcome> {
  fuzz.one_of([YesWins, NoWins, Invalid])
}

fn redeem_scenario() -> Fuzzer<(Outcome, Int, Int, Int, Int)> {
  fuzz.int_between(1, 500)
    |> fuzz.and_then(
        fn(sets) {
          fuzz.int_between(0, sets)
            |> fuzz.and_then(
                fn(yes) {
                  fuzz.int_between(0, sets)
                    |> fuzz.and_then(
                        fn(no) {
                          fuzz.int_between(-3, 3)
                            |> fuzz.and_then(
                                fn(slack) {
                                  outcome_fuzzer()
                                    |> fuzz.map(
                                        fn(outcome) {
                                          (outcome, sets, yes, no, slack)
                                        },
                                      )
                                },
                              )
                        },
                      )
                },
              )
        },
      )
}

/// After resolution a burn of (`yes`, `no`) shares may take out exactly up to
/// their worth minus the fee, never one lovelace more: solvency.
test prop_redeem_never_overpays(
  (outcome, sets, yes, no, slack) via redeem_scenario(),
) {
  let vault = sets * unit
  let take = allowed(outcome, yes, no) + slack
  fuzz.label_if(@"overpay attempt", slack > 0)
  let t = settle_tx(
    resolved(outcome),
    -yes,
    -no,
    [ada_vault(0, vault)],
    [ada_vault_out(vault - take)],
    close_time,
    close_time + 10,
  )
  if slack <= 0 {
    settle(t)
  } else {
    !settle(t)
  }
}

/// Whatever the outcome, every share of `sets` complete sets redeemed (in any
/// split) pays out at most what was deposited.
test prop_total_payout_bounded_by_deposit(
  (outcome, sets, yes, no, _slack) via redeem_scenario(),
) {
  // Holders of all remaining shares redeem them too.
  let first = allowed(outcome, yes, no)
  let second = allowed(outcome, sets - yes, sets - no)
  first + second <= sets * unit
}
