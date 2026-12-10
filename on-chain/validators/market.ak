use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use moiety/market.{mint_entry, validate_resolve} as market_logic
use moiety/types.{MarketDatum, MarketMint, MarketSpend}

/// Market NFT policy and market UTxO validator. Settings is the
/// contracts-library Settings instance named by the parameters; it is read
/// only when a market is created, when the market copies its fee, treasury,
/// bond, liveness and court window.
validator market(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: MarketMint, policy_id: PolicyId, tx: Transaction) {
    mint_entry(settings_policy, settings_token_name, redeemer, policy_id, tx)
  }

  spend(
    datum: Option<MarketDatum>,
    redeemer: MarketSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    validate_resolve(datum, redeemer, own_ref, tx)
  }

  else(_) {
    fail
  }
}
