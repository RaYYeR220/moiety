use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use moiety/book.{validate_order} as book_logic
use moiety/types.{OrderDatum, OrderSpend}

/// Resting limit orders for the shares minted under `shares_policy`, for
/// markets created under `market_policy`.
validator book(market_policy: PolicyId, shares_policy: PolicyId) {
  spend(
    datum: Option<OrderDatum>,
    redeemer: OrderSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    validate_order(market_policy, shares_policy, datum, redeemer, own_ref, tx)
  }

  else(_) {
    fail
  }
}
