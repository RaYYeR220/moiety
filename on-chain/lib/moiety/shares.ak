//// Shares: the conditional-token settlement layer.
////
//// One unit of collateral mints a complete set (one YES share and one NO
//// share). Until the market settles, a complete set always burns back for
//// one unit. Once the market is
//// resolved, a winning share pays one unit (minus the market's fee), a losing
//// share pays nothing, and on `Invalid` every share pays half a unit.
////
//// Collateral is sharded across any number of vault UTxOs tagged with the
//// market id. The minting policy does all accounting per market: it compares
//// the collateral that left and entered the market's vaults with the shares
//// minted or burned. Vault UTxOs only check that the policy runs for their
//// market, so solvency is enforced in exactly one place.
////
//// Exits never depend on Settings: burns, redemptions, refunds and sweeps
//// read only the market and the vaults. Settings is read only to refuse new
//// shares while the protocol is paused.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Mint, Output, OutputReference, Transaction,
}
use moiety/types.{
  AssetClass, Invalid, MarketDatum, MarketId, NoWins, Outcome, Release, Settle,
  SharesMint, Sweep, SweepOf, VaultDatum, VaultSpend, Yes, YesWins,
}
use moiety/utils.{
  amount_of, bps, ends_by, find_market, inputs_at, is_lovelace, market_of_share,
  only_lovelace_and, paid_asset_with_tag, paid_with_tag, read_params,
  redeemer_of, script_address, share_name, starts_after, strictly_ascending,
}

/// Collateral and lovelace held by a group of vault UTxOs.
type Holdings {
  collateral: Int,
  lovelace: Int,
}

/// Minting policy: per-market accounting for every listed market.
pub fn validate_settle(
  market_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  redeemer: SharesMint,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let Settle { markets } = redeemer
  expect markets != []
  expect strictly_ascending(markets)

  // Every token of this policy minted or burned belongs to a listed market.
  let minted = dict.to_pairs(assets.tokens(tx.mint, policy_id))
  expect
    list.all(
      minted,
      fn(Pair(name, _)) {
        when market_of_share(name) is {
          Some(market) -> list.has(markets, market)
          None -> False
        }
      },
    )

  let vault_inputs = inputs_at(tx.inputs, policy_id)
  list.all(
    markets,
    fn(market) {
      settle_market(
        market_policy,
        settings_policy,
        settings_token_name,
        policy_id,
        market,
        vault_inputs,
        tx,
      )
    },
  )
}

fn settle_market(
  market_policy: PolicyId,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  policy_id: PolicyId,
  market: MarketId,
  vault_inputs: List<Input>,
  tx: Transaction,
) -> Bool {
  let terms = find_market(tx.reference_inputs, market_policy, market)
  let collateral = terms.collateral
  let tag: Data = VaultDatum { market }
  let yes = assets.quantity_of(tx.mint, policy_id, share_name(Yes, market))
  let no = assets.quantity_of(tx.mint, policy_id, share_name(types.No, market))

  let before = vault_inputs_holdings(vault_inputs, tag, collateral)
  let after = vault_outputs_holdings(tx.outputs, policy_id, tag, collateral)
  let delta = after.collateral - before.collateral

  // In vaults of non-ada markets, ada only pays for min-UTxO and never leaves
  // through settlement (it leaves only through a sweep).
  expect is_lovelace(collateral) || after.lovelace >= before.lovelace

  let range = tx.validity_range
  when terms.outcome is {
    Some(outcome) -> redeem(terms, outcome, yes, no, delta)
    None ->
      if starts_after(range, terms.resolve_deadline) {
        // Unresolved past the deadline: the market is Invalid.
        redeem(terms, Invalid, yes, no, delta)
      } else if yes != no {
        // Before settlement only complete sets move.
        False
      } else if yes > 0 {
        let params = read_params(tx, settings_policy, settings_token_name)
        and {
          !params.paused,
          ends_by(range, terms.close_time),
          delta >= yes * terms.unit,
        }
      } else {
        // Burning complete sets returns one unit each, at any time.
        delta >= yes * terms.unit
      }
  }
}

/// Settled market: shares only burn, and the vaults release at most what the
/// burned shares are worth, minus the fee the market was created with.
fn redeem(
  terms: MarketDatum,
  outcome: Outcome,
  yes: Int,
  no: Int,
  delta: Int,
) -> Bool {
  let payout = when outcome is {
    YesWins -> -yes * terms.unit
    NoWins -> -no * terms.unit
    Invalid -> ( -yes - no ) * terms.unit / 2
  }
  // The fee applies to winning payouts only: on Invalid every share is
  // refunded exactly half a unit, so a complete set is still worth one unit.
  let fee = when outcome is {
    Invalid -> 0
    _ -> payout * terms.fee_bps / bps
  }
  and {
    yes <= 0,
    no <= 0,
    delta >= -(payout - fee),
  }
}

fn vault_inputs_holdings(
  vault_inputs: List<Input>,
  tag: Data,
  collateral: AssetClass,
) -> Holdings {
  list.foldl(
    vault_inputs,
    Holdings { collateral: 0, lovelace: 0 },
    fn(input, acc) {
      if input.output.datum == InlineDatum(tag) {
        Holdings {
          collateral: acc.collateral + amount_of(input.output.value, collateral),
          lovelace: acc.lovelace + assets.lovelace_of(input.output.value),
        }
      } else {
        acc
      }
    },
  )
}

/// Vault outputs of one market. Every output at the vault script carrying the
/// market's tag must be a clean vault: canonical address (no foreign stake
/// credential), no reference script, nothing but ada and the collateral.
fn vault_outputs_holdings(
  outputs: List<Output>,
  policy_id: PolicyId,
  tag: Data,
  collateral: AssetClass,
) -> Holdings {
  let canonical = script_address(policy_id)
  list.foldl(
    outputs,
    Holdings { collateral: 0, lovelace: 0 },
    fn(output, acc) {
      if output.address.payment_credential == Script(policy_id) && output.datum == InlineDatum(
        tag,
      ) {
        expect output.address == canonical
        expect output.reference_script == None
        expect only_lovelace_and(output.value, collateral)
        Holdings {
          collateral: acc.collateral + amount_of(output.value, collateral),
          lovelace: acc.lovelace + assets.lovelace_of(output.value),
        }
      } else {
        acc
      }
    },
  )
}

/// Spending validator of a vault UTxO.
pub fn validate_vault(
  market_policy: PolicyId,
  datum: VaultDatum,
  redeemer: VaultSpend,
  own_ref: OutputReference,
  tx: Transaction,
) -> Bool {
  expect Some(own_input) = list.find(
    tx.inputs,
    fn(input) { input.output_reference == own_ref },
  )
  expect Script(own_policy) = own_input.output.address.payment_credential
  // Vault UTxOs carry their tag inline, which is the only form the policy
  // counts; anything else at this address is not a vault and stays put.
  expect InlineDatum(_) = own_input.output.datum
  when redeemer is {
    // The minting policy must run and account for this vault's market.
    Release -> {
      expect Some(raw) = redeemer_of(tx, Mint(own_policy))
      expect Settle { markets }: SharesMint = raw
      list.has(markets, datum.market)
    }
    // After the claim deadline everything left goes to the market's
    // treasury, in a transaction that settles no shares at all.
    Sweep -> {
      let terms = find_market(tx.reference_inputs, market_policy, datum.market)
      let tag: Data = VaultDatum { market: datum.market }
      let swept = vault_inputs_holdings(
        inputs_at(tx.inputs, own_policy),
        tag,
        terms.collateral,
      )
      let receipt: Data = SweepOf { market: datum.market }
      and {
        starts_after(tx.validity_range, terms.claim_deadline),
        dict.is_empty(assets.tokens(tx.mint, own_policy)),
        paid_asset_with_tag(
          tx.outputs,
          terms.treasury,
          receipt,
          terms.collateral,
        ) >= swept.collateral,
        is_lovelace(terms.collateral) || paid_with_tag(
          tx.outputs,
          terms.treasury,
          receipt,
        ) >= swept.lovelace,
      }
    }
  }
}
