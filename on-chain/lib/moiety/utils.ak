//// Small, audited-once helpers shared by every Moiety validator: time bounds,
//// asset arithmetic, share naming, Settings access and market lookup.

use aiken/builtin
use aiken/cbor
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, blake2b_224}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Redeemer, ScriptPurpose,
  Transaction, ValidityRange,
}
use contracts_library/settings/utils.{get_settings_datum}
use moiety/types.{
  AssetClass, MarketDatum, MarketId, ProtocolParams, ProtocolSettings, Side, Yes,
}

/// Highest fee a market may carry: 10% of a winning payout.
pub const max_fee_bps = 1000

/// Basis-point denominator.
pub const bps = 10000

/// Floors that hold whatever Settings says: a market's bond, liveness and
/// claim window can be made longer by governance, never vanishingly small.
pub const min_bond = 1_000_000

pub const min_liveness = 10_000

pub const min_claim_window = 10_000

// ## Time

/// The validity range ends at or before `t` (the transaction cannot be
/// included after `t`). An unbounded upper end never qualifies.
pub fn ends_by(range: ValidityRange, t: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(hi) -> hi <= t
    _ -> False
  }
}

/// The validity range starts at or after `t` (the transaction cannot be
/// included before `t`). An unbounded lower end never qualifies.
pub fn starts_from(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lo) -> lo >= t
    _ -> False
  }
}

/// The validity range starts strictly after `t`.
pub fn starts_after(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lo) -> lo > t
    _ -> False
  }
}

/// The finite upper end of the validity range; fails when unbounded.
pub fn upper_end(range: ValidityRange) -> Int {
  expect Finite(hi) = range.upper_bound.bound_type
  hi
}

// ## Identifiers

/// The 28-byte identifier derived from a spent output reference. Output
/// references are unique on the ledger, so a seed spent once yields an
/// identifier no one can ever mint again.
pub fn derive_id(seed: OutputReference) -> ByteArray {
  blake2b_224(cbor.serialise(seed))
}

/// Asset name of a share: one side byte followed by the 28-byte market id.
pub fn share_name(side: Side, market: MarketId) -> AssetName {
  let tag = when side is {
    Yes -> #"01"
    _ -> #"02"
  }
  bytearray.concat(tag, market)
}

/// The market an asset name belongs to, if it is a well-formed share name.
pub fn market_of_share(name: AssetName) -> Option<MarketId> {
  if bytearray.length(name) == 29 {
    let tag = bytearray.at(name, 0)
    if tag == 1 || tag == 2 {
      Some(bytearray.drop(name, 1))
    } else {
      None
    }
  } else {
    None
  }
}

// ## Assets

pub fn is_lovelace(asset: AssetClass) -> Bool {
  asset.policy == assets.ada_policy_id && asset.name == assets.ada_asset_name
}

pub fn amount_of(value: Assets, asset: AssetClass) -> Int {
  assets.quantity_of(value, asset.policy, asset.name)
}

/// A well-formed asset class: lovelace, or a 28-byte policy with a name of at
/// most 32 bytes.
pub fn is_valid_asset(asset: AssetClass) -> Bool {
  is_lovelace(asset) || bytearray.length(asset.policy) == 28 && bytearray.length(
    asset.name,
  ) <= 32
}

/// `value` holds nothing but lovelace and `asset`.
pub fn only_lovelace_and(value: Assets, asset: AssetClass) -> Bool {
  value
    |> assets.add(asset.policy, asset.name, -amount_of(value, asset))
    |> assets.without_lovelace
    |> assets.is_zero
}

/// `value` with `asset` removed entirely.
pub fn without_asset(value: Assets, asset: AssetClass) -> Assets {
  assets.add(value, asset.policy, asset.name, -amount_of(value, asset))
}

/// An address every output can be built to: 28-byte payment hash and either
/// no stake part or an inline 28-byte stake credential (no pointers).
pub fn well_formed_address(address: Address) -> Bool {
  credential_hash_ok(address.payment_credential) && when
    address.stake_credential
  is {
    None -> True
    Some(Inline(credential)) -> credential_hash_ok(credential)
    Some(_) -> False
  }
}

fn credential_hash_ok(credential: Credential) -> Bool {
  when credential is {
    VerificationKey(hash) -> bytearray.length(hash) == 28
    Script(hash) -> bytearray.length(hash) == 28
  }
}

/// Canonical script address with no stake credential.
pub fn script_address(hash: ScriptHash) -> Address {
  Address { payment_credential: Script(hash), stake_credential: None }
}

/// Inputs whose payment credential is the given script.
pub fn inputs_at(inputs: List<Input>, hash: ScriptHash) -> List<Input> {
  list.filter(
    inputs,
    fn(input) { input.output.address.payment_credential == Script(hash) },
  )
}

/// Lovelace paid to `address` by outputs tagged with the inline datum `tag`.
pub fn paid_with_tag(outputs: List<Output>, address: Address, tag: Data) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address == address && output.datum == InlineDatum(tag) {
        total + assets.lovelace_of(output.value)
      } else {
        total
      }
    },
  )
}

/// Quantity of `asset` paid to `address` by outputs tagged with `tag`.
pub fn paid_asset_with_tag(
  outputs: List<Output>,
  address: Address,
  tag: Data,
  asset: AssetClass,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, total) {
      if output.address == address && output.datum == InlineDatum(tag) {
        total + amount_of(output.value, asset)
      } else {
        total
      }
    },
  )
}

// ## Redeemers

/// The redeemer attached to a script purpose, if any.
pub fn redeemer_of(tx: Transaction, purpose: ScriptPurpose) -> Option<Redeemer> {
  pairs.get_first(tx.redeemers, purpose)
}

// ## Settings

/// Protocol parameters from the contracts-library Settings reference input.
/// `settings_policy` / `settings_token_name` always come from validator
/// parameters (see the library's `get_settings_datum` caution).
pub fn read_params(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> ProtocolParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.params
}

// ## Markets

/// The datum of market `market`, read from a reference input that sits at the
/// market script and holds its NFT. The NFT only ever lives there: the market
/// validator mints it into its own address and keeps it there.
pub fn find_market(
  reference_inputs: List<Input>,
  market_policy: PolicyId,
  market: MarketId,
) -> MarketDatum {
  expect Some(input) = list.find(
    reference_inputs,
    fn(input) {
      input.output.address.payment_credential == Script(market_policy) && assets.quantity_of(
        input.output.value,
        market_policy,
        market,
      ) == 1
    },
  )
  expect InlineDatum(raw) = input.output.datum
  expect datum: MarketDatum = raw
  datum
}

/// Strictly ascending: sorted with no duplicates.
pub fn strictly_ascending(xs: List<ByteArray>) -> Bool {
  when xs is {
    [] -> True
    [_] -> True
    [a, b, ..rest] ->
      builtin.less_than_bytearray(a, b) && strictly_ascending([b, ..rest])
  }
}

// ## Tests

test share_names_are_distinct_and_round_trip() {
  let m = #"00112233445566778899aabbccddeeff00112233445566778899aabb"
  let yes = share_name(Yes, m)
  let no = share_name(types.No, m)
  yes != no && market_of_share(yes) == Some(m) && market_of_share(no) == Some(m)
}

test market_of_share_rejects_foreign_names() {
  market_of_share("hello") == None && market_of_share(
    #"03112233445566778899aabbccddeeff00112233445566778899aabbcc",
  ) == None
}

test strictly_ascending_rejects_duplicates() {
  strictly_ascending([#"01", #"02", #"03"]) && !strictly_ascending(
    [#"01", #"01"],
  ) && !strictly_ascending([#"02", #"01"])
}

test derive_id_differs_per_seed() {
  let a = OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }
  let b = OutputReference { ..a, output_index: 1 }
  derive_id(a) != derive_id(b) && bytearray.length(derive_id(a)) == 28
}
