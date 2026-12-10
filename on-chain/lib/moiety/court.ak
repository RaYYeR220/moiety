//// Court rulings: contracts-library DAO effect scripts that leave a receipt.
////
//// A dispute is judged by a DAO poll whose options are three ruling scripts
//// (YES wins, NO wins, Invalid). When the poll closes, the DAO runs the
//// winning script as a withdraw-0. That script mints one receipt token, named
//// after the poll's NFT, into its own address, where nothing can ever spend
//// it. The resolver reads the receipt to apply the ruling, at any later
//// time and by anyone, so closing a poll without applying its ruling no
//// longer erases the ruling.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{Spend, Transaction}
use contracts_library/dao/proposal/effect.{am_i_the_winner}
use contracts_library/dao/types.{EndProposal, ProposalRedeemer} as dao
use moiety/utils.{redeemer_of, script_address}

/// Receipt minting: exactly one token, named after the single poll this
/// transaction closes with this script as its winner, kept at this script.
pub fn validate_receipt(
  proposal_policy: PolicyId,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  // The library's own check: exactly one poll closes here, declaring this
  // script the winner (the DAO validator has checked that against the tally).
  expect am_i_the_winner(proposal_policy, policy_id, tx)
  expect [poll] = list.filter(
    tx.inputs,
    fn(input) {
      input.output.address.payment_credential == Script(proposal_policy) && assets.has_any_nft(
        input.output.value,
        proposal_policy,
      )
    },
  )
  expect Some(raw) = redeemer_of(tx, Spend(poll.output_reference))
  expect EndProposal{winner: Some(winner)}: ProposalRedeemer = raw
  expect winner == policy_id
  expect [Pair(poll_name, 1)] = dict.to_pairs(
    assets.tokens(poll.output.value, proposal_policy),
  )
  expect [Pair(receipt_name, 1)] = dict.to_pairs(
    assets.tokens(tx.mint, policy_id),
  )
  and {
    receipt_name == poll_name,
    list.any(
      tx.outputs,
      fn(output) {
        output.address == script_address(policy_id) && assets.quantity_of(
          output.value,
          policy_id,
          poll_name,
        ) == 1
      },
    ),
  }
}

/// The withdraw-0 the DAO runs for the winning option: it only demands that
/// the receipt is minted in the same transaction (the mint checks the rest).
pub fn validate_effect(own_hash: PolicyId, tx: Transaction) -> Bool {
  when dict.to_pairs(assets.tokens(tx.mint, own_hash)) is {
    [Pair(_, 1)] -> True
    _ -> False
  }
}
