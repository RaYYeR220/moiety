use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use moiety/resolver.{
  validate_assertion, validate_authorization, validate_mint, validate_open_seat,
  validate_publish,
} as resolver_logic
use moiety/types.{
  AssertionDatum, AssertionSpend, CourtEffects, OpenSeat, ResolverMint,
}

/// Optimistic resolver with a contracts-library DAO court. Markets opt in by
/// naming `Script(<this hash>)` as their resolver. Every parameter of a
/// resolution (bond, liveness, court window, treasury) comes from the market.
/// `stake_policy` is the DAO's stake validator, where the protocol's court
/// seat (a stake position owned by this script) lives.
validator resolver(
  market_policy: PolicyId,
  proposal_policy: PolicyId,
  stake_policy: PolicyId,
  court: CourtEffects,
) {
  mint(redeemer: ResolverMint, policy_id: PolicyId, tx: Transaction) {
    validate_mint(market_policy, redeemer, policy_id, tx)
  }

  spend(
    datum: Option<AssertionDatum>,
    redeemer: AssertionSpend,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    when redeemer is {
      OpenSeat -> validate_open_seat(stake_policy, own_ref, tx)
      _ -> {
        expect Some(datum) = datum
        validate_assertion(
          market_policy,
          proposal_policy,
          court,
          datum,
          redeemer,
          own_ref,
          tx,
        )
      }
    }
  }

  withdraw(_redeemer: Data, credential: Credential, tx: Transaction) {
    expect Script(own_hash) = credential
    validate_authorization(market_policy, stake_policy, own_hash, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    validate_publish(certificate)
  }

  else(_) {
    fail
  }
}
