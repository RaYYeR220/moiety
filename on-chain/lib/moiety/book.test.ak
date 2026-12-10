//// Order book fills and cancels, and the composition that makes the book a
//// market maker without liquidity providers: two opposite bids matched by
//// minting a complete set.

use aiken/fuzz
use cardano/address.{Script, VerificationKey}
use cardano/assets.{Assets, from_asset, from_lovelace}
use cardano/transaction.{Output, Transaction}
use moiety/book.{validate_order}
use moiety/fixtures.{
  ada, alice_key, bob_key, book_hash, franken, mallory_key, market_id,
  order_input, order_output, out_ref, range, resolver_hash, settings_input,
  settings_name, settings_policy, shares_policy, tx, unit, usdm, usdm_policy,
  vault_output,
}
use moiety/shares.{validate_settle}
use moiety/types.{
  Ask, Bid, Cancel, Fill, OrderDatum, OrderKind, Settle, Side, Yes,
}
use moiety/utils.{share_name}

const expires = 900_000

fn order(side: Side, kind: OrderKind, price: Int) -> OrderDatum {
  OrderDatum {
    owner: VerificationKey(alice_key),
    market: market_id(),
    side,
    kind,
    collateral: ada,
    price,
    expires,
    previous: None,
  }
}

fn shares(side: Side, quantity: Int) -> Assets {
  from_asset(shares_policy, share_name(side, market_id()), quantity)
}

fn continued(datum: OrderDatum, index: Int) -> OrderDatum {
  OrderDatum { ..datum, previous: Some(out_ref(4, index)) }
}

/// A single fill of the order at input `index` (0) into `after`.
fn fill_tx(datum: OrderDatum, before: Assets, after: Assets) -> Transaction {
  Transaction {
    ..tx(),
    inputs: [order_input(0, datum, before)],
    reference_inputs: [fixtures.market_input(fixtures.terms(ada, None))],
    outputs: [order_output(continued(datum, 0), after)],
    validity_range: range(0, expires),
  }
}

fn fill(datum: OrderDatum, t: Transaction) -> Bool {
  validate_order(
    fixtures.market_policy,
    shares_policy,
    datum,
    Fill,
    out_ref(4, 0),
    t,
  )
}

// ## Asks: the maker sells shares

test ask_fills_partially_at_its_price() {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  fill(ask, fill_tx(ask, before, after))
}

test ask_fills_completely_and_keeps_the_proceeds() {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 10 * 600_000)
  fill(ask, fill_tx(ask, before, after))
}

test ask_fails_when_underpaid() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000 - 1)
    |> assets.merge(shares(Yes, 6))
  fill(ask, fill_tx(ask, before, after))
}

test ask_fails_handing_out_the_other_side() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000)
    |> assets.merge(shares(Yes, 10))
    |> assets.merge(shares(types.No, 3))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  fill(ask, fill_tx(ask, before, after))
}

// ## Bids: the maker buys shares

test bid_fills_partially_at_its_price() {
  let bid = order(Yes, Bid, 600_000)
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 6 * 600_000)
    |> assets.merge(shares(Yes, 4))
  fill(bid, fill_tx(bid, before, after))
}

test bid_fills_at_a_better_price_for_the_maker() {
  let bid = order(Yes, Bid, 600_000)
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 10 * 600_000 - 4 * 500_000)
    |> assets.merge(shares(Yes, 4))
  fill(bid, fill_tx(bid, before, after))
}

test bid_fails_paying_above_its_price() fail {
  let bid = order(Yes, Bid, 600_000)
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 6 * 600_000 - 1)
    |> assets.merge(shares(Yes, 4))
  fill(bid, fill_tx(bid, before, after))
}

test bid_fails_receiving_the_wrong_side() fail {
  let bid = order(Yes, Bid, 600_000)
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 6 * 600_000)
    |> assets.merge(shares(types.No, 4))
  fill(bid, fill_tx(bid, before, after))
}

test bid_in_usdm_keeps_its_ada_deposit() {
  let bid = OrderDatum { ..order(Yes, Bid, 600_000), collateral: usdm }
  let before = from_lovelace(2_000_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000)
  let after = from_lovelace(2_500_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000 - 4 * 600_000)
    |> assets.merge(shares(Yes, 4))
  fill(bid, usdm_market(fill_tx(bid, before, after)))
}

test bid_in_usdm_fails_losing_its_ada_deposit() fail {
  let bid = OrderDatum { ..order(Yes, Bid, 600_000), collateral: usdm }
  let before = from_lovelace(2_000_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000)
  let after = from_lovelace(1_500_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000 - 4 * 600_000)
    |> assets.merge(shares(Yes, 4))
  fill(bid, usdm_market(fill_tx(bid, before, after)))
}

fn usdm_market(t: Transaction) -> Transaction {
  Transaction {
    ..t,
    reference_inputs: [fixtures.market_input(fixtures.terms(usdm, None))],
  }
}

/// Prices are quoted in the market's collateral: an order quoting another
/// asset is never filled.
test fill_fails_for_an_order_quoting_another_collateral() fail {
  let bid = OrderDatum { ..order(Yes, Bid, 600_000), collateral: usdm }
  let before = from_lovelace(2_000_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000)
  let after = from_lovelace(2_500_000)
    |> assets.add(usdm_policy, "USDM", 6_000_000 - 4 * 600_000)
    |> assets.merge(shares(Yes, 4))
  fill(bid, fill_tx(bid, before, after))
}

// ## Attacks on fills

test fill_fails_after_expiry() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  fill(
    ask,
    Transaction {
      ..fill_tx(ask, before, after),
      validity_range: range(0, expires + 1),
    },
  )
}

test fill_fails_rewriting_the_price() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  let t = fill_tx(ask, before, after)
  fill(
    ask,
    Transaction {
      ..t,
      outputs: [
        order_output(OrderDatum { ..continued(ask, 0), price: 1 }, after),
      ],
    },
  )
}

test fill_fails_hijacking_the_owner() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  let t = fill_tx(ask, before, after)
  fill(
    ask,
    Transaction {
      ..t,
      outputs: [
        order_output(
          OrderDatum {
            ..continued(ask, 0),
            owner: VerificationKey(mallory_key),
          },
          after,
        ),
      ],
    },
  )
}

test fill_fails_moving_the_order_to_a_franken_address() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  let t = fill_tx(ask, before, after)
  expect [out] = t.outputs
  fill(
    ask,
    Transaction {
      ..t,
      outputs: [Output { ..out, address: franken(book_hash, mallory_key) }],
    },
  )
}

test fill_fails_taking_an_unrelated_token() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000)
    |> assets.merge(shares(Yes, 10))
    |> assets.add(usdm_policy, "gift", 5)
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  fill(ask, fill_tx(ask, before, after))
}

test fill_fails_without_a_continuation() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  fill(ask, Transaction { ..fill_tx(ask, before, before), outputs: [] })
}

/// Double satisfaction: two identical orders, one continuation output. The
/// continuation names exactly one input, so the second order has none.
test two_identical_orders_cannot_share_one_continuation() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  let t = Transaction {
    ..tx(),
    inputs: [order_input(0, ask, before), order_input(1, ask, before)],
    outputs: [order_output(continued(ask, 0), after)],
    validity_range: range(0, expires),
  }
  fill(ask, t) && validate_order(
    fixtures.market_policy,
    shares_policy,
    ask,
    Fill,
    out_ref(4, 1),
    t,
  )
}

test a_zero_price_order_is_never_fillable() fail {
  let ask = order(Yes, Ask, 0)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 6))
  fill(ask, fill_tx(ask, before, after))
}

// ## Stale orders: trading stops once the market is settled

/// After the market resolves NO, a resting YES bid must not buy worthless
/// YES shares from whoever arrives first.
test fill_fails_after_the_market_is_resolved() fail {
  let bid = order(Yes, Bid, 600_000)
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 6 * 600_000)
    |> assets.merge(shares(Yes, 4))
  let t = fill_tx(bid, before, after)
  fill(
    bid,
    Transaction {
      ..t,
      reference_inputs: [
        fixtures.market_input(fixtures.terms(ada, Some(types.NoWins))),
      ],
    },
  )
}

test fill_fails_past_the_resolve_deadline() fail {
  let bid = OrderDatum { ..order(Yes, Bid, 600_000), expires: 5_000_000 }
  let before = from_lovelace(2_000_000 + 10 * 600_000)
  let after = from_lovelace(2_000_000 + 6 * 600_000)
    |> assets.merge(shares(Yes, 4))
  let t = fill_tx(bid, before, after)
  fill(
    bid,
    Transaction {
      ..t,
      validity_range: range(
        fixtures.resolve_deadline,
        fixtures.resolve_deadline + 1,
      ),
    },
  )
}

test fill_fails_without_the_market_reference() fail {
  let ask = order(Yes, Ask, 600_000)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  fill(ask, Transaction { ..fill_tx(ask, before, after), reference_inputs: [] })
}

test fill_after_close_before_resolution_still_trades() {
  let ask = OrderDatum { ..order(Yes, Ask, 600_000), expires: 1_500_000 }
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, 10))
  let after = from_lovelace(2_000_000 + 4 * 600_000)
    |> assets.merge(shares(Yes, 6))
  let t = fill_tx(ask, before, after)
  fill(ask, Transaction { ..t, validity_range: range(1_100_000, 1_200_000) })
}

// ## Cancel

test owner_cancels() {
  let ask = order(Yes, Ask, 600_000)
  validate_order(
    fixtures.market_policy,
    shares_policy,
    ask,
    Cancel,
    out_ref(4, 0),
    Transaction { ..tx(), extra_signatories: [alice_key] },
  )
}

test stranger_cannot_cancel() fail {
  let ask = order(Yes, Ask, 600_000)
  validate_order(
    fixtures.market_policy,
    shares_policy,
    ask,
    Cancel,
    out_ref(4, 0),
    Transaction { ..tx(), extra_signatories: [mallory_key] },
  )
}

test a_script_owner_cancels_through_its_withdrawal() {
  let ask = OrderDatum {
    ..order(Yes, Ask, 600_000),
    owner: Script(resolver_hash),
  }
  validate_order(
    fixtures.market_policy,
    shares_policy,
    ask,
    Cancel,
    out_ref(4, 0),
    Transaction { ..tx(), withdrawals: [Pair(Script(resolver_hash), 0)] },
  )
}

// ## Mint-match: two opposite bids, one fresh complete set

fn match_tx(yes_price: Int, no_price: Int, matcher_keeps: Int) -> Transaction {
  let yes_bid = OrderDatum {
    ..order(Yes, Bid, yes_price),
    owner: VerificationKey(alice_key),
  }
  let no_bid = OrderDatum {
    ..order(types.No, Bid, no_price),
    owner: VerificationKey(bob_key),
  }
  let k = 5
  Transaction {
    ..tx(),
    inputs: [
      order_input(0, yes_bid, from_lovelace(2_000_000 + k * yes_price)),
      order_input(1, no_bid, from_lovelace(2_000_000 + k * no_price)),
    ],
    reference_inputs: [
      fixtures.market_input(fixtures.terms(ada, None)),
      settings_input(fixtures.params()),
    ],
    mint: shares(Yes, k) |> assets.merge(shares(types.No, k)),
    outputs: [
      order_output(
        continued(yes_bid, 0),
        from_lovelace(2_000_000) |> assets.merge(shares(Yes, k)),
      ),
      order_output(
        continued(no_bid, 1),
        from_lovelace(2_000_000) |> assets.merge(shares(types.No, k)),
      ),
      vault_output(market_id(), from_lovelace(k * unit)),
      fixtures.pay(
        fixtures.key_address(mallory_key),
        from_lovelace(matcher_keeps),
      ),
    ],
    validity_range: range(0, expires),
  }
}

fn matched(yes_price: Int, no_price: Int, t: Transaction) -> Bool {
  let yes_bid = OrderDatum {
    ..order(Yes, Bid, yes_price),
    owner: VerificationKey(alice_key),
  }
  let no_bid = OrderDatum {
    ..order(types.No, Bid, no_price),
    owner: VerificationKey(bob_key),
  }
  and {
    validate_order(
      fixtures.market_policy,
      shares_policy,
      yes_bid,
      Fill,
      out_ref(4, 0),
      t,
    ),
    validate_order(
      fixtures.market_policy,
      shares_policy,
      no_bid,
      Fill,
      out_ref(4, 1),
      t,
    ),
    validate_settle(
      fixtures.market_policy,
      settings_policy,
      settings_name,
      Settle { markets: [market_id()] },
      shares_policy,
      t,
    ),
  }
}

/// YES at 0.62 and NO at 0.40 add up to 1.02 per set: the matcher mints five
/// sets, both makers get their side at their price, the vault gets five units
/// and the matcher keeps the 0.02 spread.
test opposite_bids_match_by_minting_a_complete_set() {
  matched(620_000, 400_000, match_tx(620_000, 400_000, 5 * 20_000))
}

/// Bids adding up to less than a unit release less than a set costs; the
/// ledger's balance rule makes the matcher fund the difference itself. The
/// validators need not know: each maker still trades at its own price.
test a_matcher_may_subsidise_bids_below_one_unit() {
  matched(600_000, 390_000, match_tx(600_000, 390_000, 0))
}

test the_matcher_cannot_take_more_than_the_spread() fail {
  let t = match_tx(620_000, 400_000, 5 * 20_000)
  expect [yes_out, no_out, vault, _] = t.outputs
  matched(
    620_000,
    400_000,
    Transaction {
      ..t,
      outputs: [
        yes_out,
        no_out,
        Output { ..vault, value: from_lovelace(5 * unit - 1) },
        fixtures.pay(
          fixtures.key_address(mallory_key),
          from_lovelace(5 * 20_000 + 1),
        ),
      ],
    },
  )
}

// ## Properties

fn fill_scenario() -> Fuzzer<(Int, Int, Int)> {
  fuzz.int_between(1, unit - 1)
    |> fuzz.and_then(
        fn(price) {
          fuzz.int_between(1, 1_000)
            |> fuzz.and_then(
                fn(k) {
                  fuzz.int_between(-5, 5)
                    |> fuzz.map(fn(slack) { (price, k, slack) })
                },
              )
        },
      )
}

/// An ask is filled exactly when the maker receives at least `price` per share.
test prop_ask_never_sells_below_its_price((price, k, slack) via fill_scenario()) {
  let ask = order(Yes, Ask, price)
  let before = from_lovelace(2_000_000) |> assets.merge(shares(Yes, k))
  let after = from_lovelace(2_000_000 + k * price + slack)
  fuzz.label_if(@"underpaid", slack < 0)
  let accepted = fill(ask, fill_tx(ask, before, after))
  accepted == ( slack >= 0 )
}

/// A bid is filled exactly when the maker pays at most `price` per share.
test prop_bid_never_buys_above_its_price((price, k, slack) via fill_scenario()) {
  let bid = order(Yes, Bid, price)
  let before = from_lovelace(2_000_000 + k * price + 10)
  let after = from_lovelace(2_000_000 + 10 - slack)
    |> assets.merge(shares(Yes, k))
  fuzz.label_if(@"overpaid", slack > 0)
  let accepted = fill(bid, fill_tx(bid, before, after))
  accepted == ( slack <= 0 )
}
