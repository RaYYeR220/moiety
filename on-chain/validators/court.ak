use cardano/address.{Credential, Script}
use cardano/assets.{PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{OutputReference, Transaction}
use moiety/court.{validate_effect, validate_receipt} as court_logic
use moiety/resolver.{validate_publish} as resolver_logic
use moiety/types.{Ruling}

/// A court ruling, as a contracts-library DAO effect script. Each ruling
/// (`YesWins`, `NoWins`, `Invalid`) is a distinct script, so a closed poll's
/// winning effect names the ruling. When it wins it mints a permanent receipt
/// named after the poll into its own address; the resolver reads that receipt
/// to apply the ruling.
validator court(proposal_policy: PolicyId, _ruling: Ruling) {
  mint(_redeemer: Data, policy_id: PolicyId, tx: Transaction) {
    validate_receipt(proposal_policy, policy_id, tx)
  }

  withdraw(_redeemer: Data, credential: Credential, tx: Transaction) {
    expect Script(own_hash) = credential
    validate_effect(own_hash, tx)
  }

  // Receipts are permanent: nothing held here can ever be spent.
  spend(
    _datum: Option<Data>,
    _redeemer: Data,
    _own_ref: OutputReference,
    _tx: Transaction,
  ) {
    False
  }

  publish(_redeemer: Data, certificate: Certificate, _tx: Transaction) {
    validate_publish(certificate)
  }

  else(_) {
    fail
  }
}
