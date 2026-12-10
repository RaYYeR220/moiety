use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use moiety/shares.{validate_settle, validate_vault} as shares_logic
use moiety/types.{SharesMint, VaultDatum, VaultSpend}

/// Outcome shares (minting policy) and collateral vaults (spending validator)
/// of every market created under `market_policy`.
validator shares(
  market_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  mint(redeemer: SharesMint, policy_id: PolicyId, tx: Transaction) {
    validate_settle(
      market_policy,
      settings_policy,
      settings_token_name,
      redeemer,
      policy_id,
      tx,
    )
  }

  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    validate_vault(
      market_policy,
      settings_policy,
      settings_token_name,
      datum,
      redeemer,
      own_ref,
      tx,
    )
  }

  else(_) {
    fail
  }
}
