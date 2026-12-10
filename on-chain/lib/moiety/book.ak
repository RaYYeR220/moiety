//// Book: resting limit orders for shares, filled by anyone, with no batcher.
////
//// An order UTxO holds what the maker offers (collateral for a bid, shares
//// for an ask) and accumulates what the maker receives. A fill recreates the
//// order at the same address with the same terms, moving shares and
//// collateral at the order's price or better for the maker. Partial fills
//// are just smaller moves; the maker cancels to take everything home.
////
//// The book reads a market only to stop trading once it is settled; it
//// knows nothing about minting, and the shares policy knows nothing about
//// orders. Matching a YES bid at p with a NO bid at q
//// (p + q >= one unit) is two ordinary bid fills plus a complete-set mint in
//// the same transaction: the two validators compose without referring to
//// each other.

use aiken/collection/list
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use contracts_library/authorization.{is_authorized}
use moiety/types.{Ask, AssetClass, Bid, Cancel, Fill, OrderDatum, OrderSpend}
use moiety/utils.{
  amount_of, ends_by, find_market, is_lovelace, share_name, without_asset,
}

pub fn validate_order(
  market_policy: PolicyId,
  shares_policy: PolicyId,
  datum: OrderDatum,
  redeemer: OrderSpend,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  when redeemer is {
    Cancel -> is_authorized(datum.owner, tx.extra_signatories, tx.withdrawals)
    Fill -> validate_fill(market_policy, shares_policy, datum, own_ref, tx)
  }
}

fn validate_fill(
  market_policy: PolicyId,
  shares_policy: PolicyId,
  datum: OrderDatum,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )

  // Exactly one continuation, recognised by its datum, which names this very
  // input: no other order can claim the same output.
  let expected: Data = OrderDatum { ..datum, previous: Some(own_ref) }
  expect [continuation] = list.filter(
    tx.outputs,
    fn(output) { output.datum == InlineDatum(expected) },
  )

  let share = AssetClass {
    policy: shares_policy,
    name: share_name(datum.side, datum.market),
  }
  let collateral = datum.collateral
  let before = own_input.output.value
  let after = continuation.value
  let shares_in = amount_of(after, share) - amount_of(before, share)
  let collateral_in = amount_of(after, collateral) - amount_of(
    before,
    collateral,
  )

  // Everything other than the two traded assets (and ada, which may only be
  // topped up for min-UTxO) is untouched.
  let rest = fn(value) {
    value
      |> without_asset(share)
      |> without_asset(collateral)
      |> assets.without_lovelace
  }

  // Orders trade only while their market is unresolved and inside its
  // resolution window: once the outcome is known (or the market is Invalid),
  // a resting order would be a free option for whoever fills it.
  let terms = find_market(tx.reference_inputs, market_policy, datum.market)

  and {
    datum.price > 0,
    ends_by(tx.validity_range, datum.expires),
    terms.outcome == None,
    ends_by(tx.validity_range, terms.resolve_deadline),
    // Prices are quoted in the market's own collateral.
    datum.collateral == terms.collateral,
    continuation.address == own_input.output.address,
    continuation.reference_script == None,
    when datum.kind is {
      // The maker receives shares and pays at most `price` for each.
      Bid -> and {
          shares_in > 0,
          collateral_in <= 0,
          -collateral_in <= shares_in * datum.price,
        }
      // The maker gives shares and receives at least `price` for each.
      Ask -> and {
          shares_in < 0,
          collateral_in >= -shares_in * datum.price,
        }
    },
    rest(after) == rest(before),
    is_lovelace(collateral) || assets.lovelace_of(after) >= assets.lovelace_of(
      before,
    ),
  }
}
