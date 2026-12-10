use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use moiety/resolver.{
  validate_assertion, validate_authorization, validate_mint, validate_publish,
} as resolver_logic
use moiety/types.{AssertionDatum, AssertionSpend, CourtEffects, ResolverMint}
use moiety/utils.{read_params}

/// Optimistic resolver with a contracts-library DAO court. Markets opt in by
/// naming `Script(<this hash>)` as their resolver.
validator resolver(
  market_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  proposal_policy: PolicyId,
  court: CourtEffects,
) {
  mint(redeemer: ResolverMint, policy_id: PolicyId, tx: Transaction) {
    validate_mint(
      market_policy,
      fn() { read_params(tx, settings_policy, settings_token_name) },
      redeemer,
      policy_id,
      tx,
    )
  }

  spend(
    datum: Option<AssertionDatum>,
    redeemer: AssertionSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    validate_assertion(
      market_policy,
      proposal_policy,
      court,
      fn() { read_params(tx, settings_policy, settings_token_name) },
      datum,
      redeemer,
      own_ref,
      tx,
    )
  }

  withdraw(_redeemer: Data, credential: Credential, tx: Transaction) {
    expect Script(own_hash) = credential
    validate_authorization(market_policy, own_hash, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    validate_publish(certificate)
  }

  else(_) {
    fail
  }
}
