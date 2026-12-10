//// Test fixtures: deterministic hashes, addresses and transaction pieces used
//// by the `*.test.ak` modules. Nothing here is linked into a validator.

use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  ValidityRange, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use moiety/types.{
  AssetClass, CourtEffects, MarketDatum, MarketId, OrderDatum, Outcome,
  ProtocolParams, ProtocolSettings, VaultDatum,
}
use moiety/utils.{derive_id, script_address}

// ## Hashes

pub const settings_policy =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

pub const settings_name = "moiety-settings"

pub const market_policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const shares_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const book_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const resolver_hash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const proposal_policy =
  #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

pub const stake_policy =
  #"e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5"

pub const court_yes =
  #"f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"

pub const court_no = #"f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2"

pub const court_invalid =
  #"f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3f3"

pub const resolver_key =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

pub const alice_key =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

pub const bob_key = #"a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3"

pub const mallory_key =
  #"a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4"

pub const treasury_key =
  #"7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e7e"

pub const question =
  #"9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a"

pub const usdm_policy =
  #"c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad"

pub const usdm = AssetClass { policy: usdm_policy, name: "USDM" }

pub const ada = AssetClass { policy: "", name: "" }

pub const court =
  CourtEffects {
    yes_wins: court_yes,
    no_wins: court_no,
    invalid: court_invalid,
  }

// ## Time (POSIX ms)

pub const close_time = 1_000_000

pub const resolve_deadline = 2_000_000

pub const claim_deadline = 3_000_000

pub const unit = 1_000_000

pub const fee_bps = 200

pub const bond = 50_000_000

pub const liveness = 100_000

pub const court_window = 300_000

pub fn range(lower: Int, upper: Int) -> ValidityRange {
  interval.between(lower, upper)
}

// ## Addresses

pub fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

pub fn treasury() -> Address {
  key_address(treasury_key)
}

/// A script address carrying someone else's stake credential.
pub fn franken(hash: ByteArray, stake_key: ByteArray) -> Address {
  address.from_script(hash) |> address.with_delegation_key(stake_key)
}

// ## References

pub fn out_ref(tag: Int, index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id(tag), output_index: index }
}

/// Distinct 32-byte transaction ids per tag.
fn tx_id(tag: Int) -> ByteArray {
  when tag is {
    0 -> #"0000000000000000000000000000000000000000000000000000000000000000"
    1 -> #"1111111111111111111111111111111111111111111111111111111111111111"
    2 -> #"2222222222222222222222222222222222222222222222222222222222222222"
    3 -> #"3333333333333333333333333333333333333333333333333333333333333333"
    4 -> #"4444444444444444444444444444444444444444444444444444444444444444"
    5 -> #"5555555555555555555555555555555555555555555555555555555555555555"
    6 -> #"6666666666666666666666666666666666666666666666666666666666666666"
    7 -> #"7777777777777777777777777777777777777777777777777777777777777777"
    8 -> #"8888888888888888888888888888888888888888888888888888888888888888"
    _ -> #"9999999999999999999999999999999999999999999999999999999999999999"
  }
}

/// The seed every test market is created from.
pub fn seed() -> OutputReference {
  out_ref(1, 0)
}

pub fn market_id() -> MarketId {
  derive_id(seed())
}

/// A second, independent market.
pub fn other_seed() -> OutputReference {
  out_ref(2, 0)
}

pub fn other_market_id() -> MarketId {
  derive_id(other_seed())
}

// ## Settings

pub fn params() -> ProtocolParams {
  ProtocolParams {
    paused: False,
    fee_bps,
    creation_fee: 5_000_000,
    treasury: treasury(),
    bond,
    liveness,
    court_window,
    min_claim_window: 100_000,
  }
}

pub fn settings_input(p: ProtocolParams) -> Input {
  let current: Data = ProtocolSettings { params: p }
  Input {
    output_reference: out_ref(9, 9),
    output: Output {
      address: address.from_script(settings_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(settings_policy, settings_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

// ## Markets

pub fn terms(collateral: AssetClass, outcome: Option<Outcome>) -> MarketDatum {
  MarketDatum {
    question,
    collateral,
    unit,
    close_time,
    resolve_deadline,
    claim_deadline,
    resolver: VerificationKey(resolver_key),
    fee_bps,
    treasury: treasury(),
    bond,
    liveness,
    court_window,
    outcome,
  }
}

pub fn market_output_for(market: MarketId, datum: MarketDatum) -> Output {
  Output {
    address: script_address(market_policy),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(market_policy, market, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn market_input_for(market: MarketId, datum: MarketDatum) -> Input {
  Input {
    output_reference: out_ref(8, 0),
    output: market_output_for(market, datum),
  }
}

pub fn market_input(datum: MarketDatum) -> Input {
  market_input_for(market_id(), datum)
}

// ## Vaults

pub fn vault_output(market: MarketId, value: Assets) -> Output {
  Output {
    address: script_address(shares_policy),
    value,
    datum: InlineDatum(VaultDatum { market }),
    reference_script: None,
  }
}

pub fn vault_input(index: Int, market: MarketId, value: Assets) -> Input {
  Input {
    output_reference: out_ref(3, index),
    output: vault_output(market, value),
  }
}

// ## Wallet UTxOs

pub fn wallet_input(
  reference: OutputReference,
  key: ByteArray,
  value: Assets,
) -> Input {
  Input {
    output_reference: reference,
    output: Output {
      address: key_address(key),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn pay(to: Address, value: Assets) -> Output {
  Output { address: to, value, datum: NoDatum, reference_script: None }
}

pub fn pay_tagged(to: Address, value: Assets, tag: Data) -> Output {
  Output { address: to, value, datum: InlineDatum(tag), reference_script: None }
}

// ## Orders

pub fn order_output(datum: OrderDatum, value: Assets) -> Output {
  Output {
    address: script_address(book_hash),
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn order_input(index: Int, datum: OrderDatum, value: Assets) -> Input {
  Input {
    output_reference: out_ref(4, index),
    output: order_output(datum, value),
  }
}

// ## Transactions

pub fn tx() -> Transaction {
  placeholder
}

pub fn script_credential(hash: ByteArray) -> address.Credential {
  Script(hash)
}
