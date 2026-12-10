//// Market: a one-shot NFT that carries a market's immutable terms and, once,
//// its outcome. The market UTxO is touched by exactly two transactions in its
//// life, creation and resolution; every other contract reads it as a
//// reference input, so trading never contends on it.

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use contracts_library/authorization.{is_authorized}
use moiety/types.{
  CreateMarket, CreationFee, MarketDatum, MarketMint, MarketSpend, Outcome,
  ProtocolParams, Resolve,
}
use moiety/utils.{
  derive_id, ends_by, is_valid_asset, max_fee_bps, paid_with_tag, read_params,
  script_address, starts_from,
}

/// Minting policy of the market NFT.
pub fn validate_create(
  params: ProtocolParams,
  redeemer: MarketMint,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let CreateMarket { seed, output_index } = redeemer
  let market = derive_id(seed)

  // The seed is spent here, so this market id can never be minted again.
  expect list.any(tx.inputs, fn(input) { input.output_reference == seed })

  // Exactly one token of this policy: the market NFT.
  expect [Pair(name, 1)] = dict.to_pairs(assets.tokens(tx.mint, policy_id))
  expect name == market

  // The NFT lands at the canonical market address with nothing but ada.
  expect Some(output) = list.at(tx.outputs, output_index)
  expect  
      Output { address, value, datum: InlineDatum(raw), reference_script: None }
    = output
  expect address == script_address(policy_id)
  expect
    assets.without_lovelace(value) == assets.from_asset(policy_id, market, 1)
  expect datum: MarketDatum = raw

  and {
    !params.paused,
    well_formed(datum, params),
    // Created strictly before trading closes.
    ends_by(tx.validity_range, datum.close_time),
    // The creation fee is paid to the treasury under this market's tag.
    paid_with_tag(tx.outputs, params.treasury, CreationFee { market }) >= params.creation_fee,
  }
}

/// Terms a market must satisfy at creation.
pub fn well_formed(datum: MarketDatum, params: ProtocolParams) -> Bool {
  and {
    datum.outcome == None,
    bytearray.length(datum.question) == 32,
    is_valid_asset(datum.collateral),
    datum.unit > 0,
    datum.unit % 2 == 0,
    datum.close_time < datum.resolve_deadline,
    datum.resolve_deadline < datum.claim_deadline,
    datum.fee_bps == params.fee_bps,
    datum.fee_bps >= 0,
    datum.fee_bps <= max_fee_bps,
    when datum.resolver is {
      VerificationKey(hash) -> bytearray.length(hash) == 28
      Script(hash) -> bytearray.length(hash) == 28
    },
  }
}

/// Spending validator of the market UTxO: record the outcome, once.
pub fn validate_resolve(
  datum: MarketDatum,
  redeemer: MarketSpend,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  let Resolve { outcome, output_index } = redeemer
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )
  expect Some(output) = list.at(tx.outputs, output_index)
  expect  
      Output { address, value, datum: InlineDatum(raw), reference_script: None }
    = output
  expect continued: MarketDatum = raw
  and {
    datum.outcome == None,
    is_authorized(datum.resolver, tx.extra_signatories, tx.withdrawals),
    // Only after trading closed and never after the deadline: a market past
    // its deadline is already Invalid and may be paying refunds.
    starts_from(tx.validity_range, datum.close_time),
    ends_by(tx.validity_range, datum.resolve_deadline),
    address == own_input.output.address,
    // Same NFT, ada can only grow.
    assets.without_lovelace(value) == assets.without_lovelace(
      own_input.output.value,
    ),
    assets.lovelace_of(value) >= assets.lovelace_of(own_input.output.value),
    continued == MarketDatum { ..datum, outcome: Some(outcome) },
  }
}

/// Entry point used by the validator wrapper: reads Settings only for
/// creation, never for resolution.
pub fn mint_entry(
  settings_policy: PolicyId,
  settings_token_name: ByteArray,
  redeemer: MarketMint,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let params = read_params(tx, settings_policy, settings_token_name)
  validate_create(params, redeemer, policy_id, tx)
}

/// Helper so tests and the resolver can name an outcome-setting redeemer.
pub fn resolve_with(outcome: Outcome, output_index: Int) -> MarketSpend {
  Resolve { outcome, output_index }
}
