//// Market NFT and resolution. Each attack is written as a transaction that
//// must be refused.

use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{from_asset, from_lovelace}
use cardano/transaction.{Input, Output, Transaction}
use moiety/fixtures.{
  ada, alice_key, close_time, franken, key_address, mallory_key, market_id,
  market_input, market_output_for, market_policy, other_market_id, params,
  pay_tagged, range, resolve_deadline, resolver_hash, resolver_key, seed,
  settings_input, settings_name, settings_policy, terms, treasury, tx, usdm,
  wallet_input,
}
use moiety/market.{mint_entry, validate_resolve}
use moiety/types.{
  CreateMarket, CreationFee, Invalid, MarketDatum, NoWins, Outcome,
  ProtocolParams, Resolve, YesWins,
}
use moiety/utils.{script_address} as utils

// ## Creation

fn create_tx(datum: MarketDatum, p: ProtocolParams) -> Transaction {
  let m = market_id()
  Transaction {
    ..tx(),
    inputs: [wallet_input(seed(), alice_key, from_lovelace(100_000_000))],
    reference_inputs: [settings_input(p)],
    mint: from_asset(market_policy, m, 1),
    outputs: [
      market_output_for(m, datum),
      pay_tagged(
        treasury(),
        from_lovelace(5_000_000),
        CreationFee { market: m },
      ),
    ],
    validity_range: range(0, close_time - 1),
  }
}

fn create(tx: Transaction) -> Bool {
  mint_entry(
    settings_policy,
    settings_name,
    CreateMarket { seed: seed(), output_index: 0 },
    market_policy,
    tx,
  )
}

fn fresh() -> MarketDatum {
  terms(ada, None)
}

test create_market() {
  create(create_tx(fresh(), params()))
}

test create_market_with_token_collateral() {
  create(create_tx(terms(usdm, None), params()))
}

test create_fails_without_spending_the_seed() fail {
  let t = create_tx(fresh(), params())
  create(
    Transaction {
      ..t,
      inputs: [
        wallet_input(fixtures.out_ref(7, 7), alice_key, from_lovelace(1)),
      ],
    },
  )
}

test create_fails_minting_a_second_nft() fail {
  let t = create_tx(fresh(), params())
  create(
    Transaction {
      ..t,
      mint: t.mint |> assets.add(market_policy, other_market_id(), 1),
    },
  )
}

test create_fails_minting_two_copies() fail {
  let t = create_tx(fresh(), params())
  create(Transaction { ..t, mint: from_asset(market_policy, market_id(), 2) })
}

test create_fails_while_paused() fail {
  create(create_tx(fresh(), ProtocolParams { ..params(), paused: True }))
}

test create_fails_without_settings_reference() fail {
  create(Transaction { ..create_tx(fresh(), params()), reference_inputs: [] })
}

test create_fails_without_creation_fee() fail {
  let t = create_tx(fresh(), params())
  expect [market_out, _] = t.outputs
  create(Transaction { ..t, outputs: [market_out] })
}

test create_fails_with_fee_tagged_for_another_market() fail {
  let t = create_tx(fresh(), params())
  expect [market_out, _] = t.outputs
  create(
    Transaction {
      ..t,
      outputs: [
        market_out,
        pay_tagged(
          treasury(),
          from_lovelace(5_000_000),
          CreationFee { market: other_market_id() },
        ),
      ],
    },
  )
}

test create_fails_with_untagged_fee() fail {
  let t = create_tx(fresh(), params())
  expect [market_out, _] = t.outputs
  create(
    Transaction {
      ..t,
      outputs: [market_out, fixtures.pay(treasury(), from_lovelace(5_000_000))],
    },
  )
}

test create_fails_after_close() fail {
  create(
    Transaction {
      ..create_tx(fresh(), params()),
      validity_range: range(0, close_time + 1),
    },
  )
}

test create_fails_with_odd_unit() fail {
  create(create_tx(MarketDatum { ..fresh(), unit: 999_999 }, params()))
}

test create_fails_with_zero_unit() fail {
  create(create_tx(MarketDatum { ..fresh(), unit: 0 }, params()))
}

test create_fails_with_fee_different_from_settings() fail {
  create(create_tx(MarketDatum { ..fresh(), fee_bps: 0 }, params()))
}

test create_fails_with_fee_above_cap() fail {
  let p = ProtocolParams { ..params(), fee_bps: 5000 }
  create(create_tx(MarketDatum { ..fresh(), fee_bps: 5000 }, p))
}

test create_fails_with_deadlines_out_of_order() fail {
  create(
    create_tx(
      MarketDatum { ..fresh(), resolve_deadline: close_time - 1 },
      params(),
    ),
  )
}

test create_fails_with_outcome_preset() fail {
  create(create_tx(terms(ada, Some(YesWins)), params()))
}

test create_fails_with_short_question_hash() fail {
  create(create_tx(MarketDatum { ..fresh(), question: #"00" }, params()))
}

test create_fails_with_malformed_resolver() fail {
  create(
    create_tx(
      MarketDatum { ..fresh(), resolver: VerificationKey(#"00") },
      params(),
    ),
  )
}

test create_fails_with_malformed_collateral() fail {
  create(
    create_tx(
      MarketDatum {
        ..fresh(),
        collateral: types.AssetClass { policy: #"00", name: "x" },
      },
      params(),
    ),
  )
}

test create_fails_at_a_franken_address() fail {
  let t = create_tx(fresh(), params())
  expect [market_out, fee] = t.outputs
  create(
    Transaction {
      ..t,
      outputs: [
        Output { ..market_out, address: franken(market_policy, mallory_key) },
        fee,
      ],
    },
  )
}

test create_fails_with_dust_in_the_market_utxo() fail {
  let t = create_tx(fresh(), params())
  expect [market_out, fee] = t.outputs
  create(
    Transaction {
      ..t,
      outputs: [
        Output {
          ..market_out,
          value: market_out.value |> assets.add(fixtures.usdm_policy, "junk", 1),
        },
        fee,
      ],
    },
  )
}

// ## Resolution

fn resolve_tx(
  datum: MarketDatum,
  outcome: Outcome,
  signers: List<ByteArray>,
  lower: Int,
  upper: Int,
) -> (Input, Transaction) {
  let input = market_input(datum)
  (
    input,
    Transaction {
      ..tx(),
      inputs: [input],
      outputs: [
        market_output_for(
          market_id(),
          MarketDatum { ..datum, outcome: Some(outcome) },
        ),
      ],
      extra_signatories: signers,
      validity_range: range(lower, upper),
    },
  )
}

fn resolve(datum: MarketDatum, outcome: Outcome, input: Input, t: Transaction) {
  validate_resolve(
    datum,
    Resolve { outcome, output_index: 0 },
    input.output_reference,
    t,
  )
}

test resolve_yes_by_the_resolver_key() {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    resolve_deadline,
  )
  resolve(fresh(), YesWins, input, t)
}

test resolve_invalid_by_the_resolver_key() {
  let (input, t) = resolve_tx(
    fresh(),
    Invalid,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  resolve(fresh(), Invalid, input, t)
}

test resolve_by_a_script_resolver_withdrawal() {
  let datum = MarketDatum { ..fresh(), resolver: Script(resolver_hash) }
  let (input, t) = resolve_tx(datum, NoWins, [], close_time, close_time + 10)
  resolve(
    datum,
    NoWins,
    input,
    Transaction { ..t, withdrawals: [Pair(Script(resolver_hash), 0)] },
  )
}

test resolve_fails_without_the_resolver_signature() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [mallory_key],
    close_time,
    close_time + 10,
  )
  resolve(fresh(), YesWins, input, t)
}

test resolve_fails_for_a_script_resolver_that_did_not_run() fail {
  let datum = MarketDatum { ..fresh(), resolver: Script(resolver_hash) }
  let (input, t) = resolve_tx(datum, NoWins, [], close_time, close_time + 10)
  resolve(datum, NoWins, input, t)
}

/// The "wrong end of the validity window": a range that merely reaches past
/// the close must not count as after the close.
test resolve_fails_when_the_range_starts_before_close() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time - 1,
    close_time + 10,
  )
  resolve(fresh(), YesWins, input, t)
}

test resolve_fails_after_the_deadline() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    resolve_deadline,
    resolve_deadline + 1,
  )
  resolve(fresh(), YesWins, input, t)
}

test resolve_fails_twice() fail {
  let resolved = terms(ada, Some(YesWins))
  let (input, t) = resolve_tx(
    resolved,
    NoWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  resolve(resolved, NoWins, input, t)
}

test resolve_fails_rewriting_the_terms() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  expect [out] = t.outputs
  let hijacked = Output {
    ..out,
    datum: transaction.InlineDatum(
      MarketDatum { ..fresh(), unit: 2, outcome: Some(YesWins) },
    ),
  }
  resolve(fresh(), YesWins, input, Transaction { ..t, outputs: [hijacked] })
}

test resolve_fails_declaring_a_different_outcome_than_recorded() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  resolve(fresh(), NoWins, input, t)
}

test resolve_fails_moving_the_nft_away() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  expect [out] = t.outputs
  resolve(
    fresh(),
    YesWins,
    input,
    Transaction {
      ..t,
      outputs: [Output { ..out, address: key_address(mallory_key) }],
    },
  )
}

test resolve_fails_to_a_franken_continuation() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  expect [out] = t.outputs
  resolve(
    fresh(),
    YesWins,
    input,
    Transaction {
      ..t,
      outputs: [Output { ..out, address: franken(market_policy, mallory_key) }],
    },
  )
}

test resolve_keeps_the_canonical_address() {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  expect [out] = t.outputs
  out.address == script_address(market_policy) && resolve(
    fresh(),
    YesWins,
    input,
    t,
  )
}

// ## Snapshots of Settings and windows

test create_fails_with_a_treasury_other_than_settings() fail {
  create(
    create_tx(
      MarketDatum { ..fresh(), treasury: key_address(mallory_key) },
      params(),
    ),
  )
}

test create_fails_with_a_bond_other_than_settings() fail {
  create(create_tx(MarketDatum { ..fresh(), bond: 1 }, params()))
}

test create_fails_with_a_liveness_other_than_settings() fail {
  create(create_tx(MarketDatum { ..fresh(), liveness: 1 }, params()))
}

test create_fails_with_a_court_window_other_than_settings() fail {
  create(create_tx(MarketDatum { ..fresh(), court_window: 0 }, params()))
}

/// Settings values are sanity-checked whatever Settings says: a zero bond or a
/// zero liveness would make resolution free or undisputable.
test create_fails_when_settings_carry_a_zero_bond() fail {
  let p = ProtocolParams { ..params(), bond: 0 }
  create(create_tx(MarketDatum { ..fresh(), bond: 0 }, p))
}

test create_fails_when_settings_carry_a_zero_liveness() fail {
  let p = ProtocolParams { ..params(), liveness: 0 }
  create(create_tx(MarketDatum { ..fresh(), liveness: 0 }, p))
}

/// A resolve window too short for liveness plus a court is a market that can
/// only ever end Invalid.
test create_fails_when_the_resolve_window_cannot_fit_a_court() fail {
  create(
    create_tx(
      MarketDatum {
        ..fresh(),
        resolve_deadline: close_time + fixtures.liveness + fixtures.court_window,
      },
      params(),
    ),
  )
}

test create_with_the_shortest_window_that_fits_a_court() {
  create(
    create_tx(
      MarketDatum {
        ..fresh(),
        resolve_deadline: close_time + fixtures.liveness + fixtures.court_window + 1,
      },
      params(),
    ),
  )
}

/// Winners get at least the claim window before a sweep can start.
test create_fails_with_a_short_claim_window() fail {
  create(
    create_tx(
      MarketDatum { ..fresh(), claim_deadline: resolve_deadline + 1 },
      params(),
    ),
  )
}

test create_fails_with_a_malformed_treasury() fail {
  let broken = cardano_address_with_short_hash()
  let p = ProtocolParams { ..params(), treasury: broken }
  create(create_tx(MarketDatum { ..fresh(), treasury: broken }, p))
}

fn cardano_address_with_short_hash() -> Address {
  Address { payment_credential: VerificationKey(#"00"), stake_credential: None }
}

// ## Genuine market UTxOs only

test resolve_fails_for_a_utxo_without_the_market_nft() fail {
  let (input, t) = resolve_tx(
    fresh(),
    YesWins,
    [resolver_key],
    close_time,
    close_time + 10,
  )
  let fake = Input {
    ..input,
    output: Output { ..input.output, value: from_lovelace(2_000_000) },
  }
  expect [out] = t.outputs
  resolve(
    fresh(),
    YesWins,
    fake,
    Transaction {
      ..t,
      inputs: [fake],
      outputs: [Output { ..out, value: from_lovelace(2_000_000) }],
    },
  )
}

// ## Floors that hold whatever Settings says

test create_fails_with_a_bond_below_the_floor() fail {
  let p = ProtocolParams { ..params(), bond: utils.min_bond - 1 }
  create(create_tx(MarketDatum { ..fresh(), bond: utils.min_bond - 1 }, p))
}

test create_fails_with_a_liveness_below_the_floor() fail {
  let p = ProtocolParams { ..params(), liveness: utils.min_liveness - 1 }
  create(
    create_tx(MarketDatum { ..fresh(), liveness: utils.min_liveness - 1 }, p),
  )
}

test create_fails_when_settings_carry_a_tiny_claim_window() fail {
  let p = ProtocolParams { ..params(), min_claim_window: 1 }
  create(create_tx(fresh(), p))
}

test create_fails_when_settings_carry_a_negative_creation_fee() fail {
  let p = ProtocolParams { ..params(), creation_fee: -1 }
  create(create_tx(fresh(), p))
}

test create_at_the_floors() {
  let p = ProtocolParams {
    ..params(),
    bond: utils.min_bond,
    liveness: utils.min_liveness,
    min_claim_window: utils.min_claim_window,
  }
  create(
    create_tx(
      MarketDatum {
        ..fresh(),
        bond: utils.min_bond,
        liveness: utils.min_liveness,
      },
      p,
    ),
  )
}
