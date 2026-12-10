use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use moiety/resolver.{validate_publish} as resolver_logic
use moiety/types.{Ruling}

/// A court ruling, as a contracts-library DAO effect script. Each ruling
/// (`YesWins`, `NoWins`, `Invalid`) is a distinct script, so a closed poll's
/// winning effect names the ruling. It does nothing but prove it won: the
/// resolver binds the specific poll and applies the ruling.
validator court(proposal_policy: PolicyId, _ruling: Ruling) {
  withdraw(_redeemer: Data, credential: Credential, tx: Transaction) {
    expect Script(own_hash) = credential
    am_i_the_winner(proposal_policy, own_hash, tx)
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    validate_publish(certificate)
  }

  else(_) {
    fail
  }
}
