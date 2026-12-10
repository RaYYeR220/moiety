use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use moiety/book.{validate_order} as book_logic
use moiety/types.{OrderDatum, OrderSpend}

/// Resting limit orders for the shares minted under `shares_policy`.
validator book(shares_policy: PolicyId) {
  spend(
    datum: Option<OrderDatum>,
    redeemer: OrderSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    validate_order(shares_policy, datum, redeemer, own_ref, tx)
  }

  else(_) {
    fail
  }
}
