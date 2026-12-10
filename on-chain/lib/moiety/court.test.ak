//// Court rulings: the receipt a winning ruling script leaves when its poll
//// closes.

use cardano/address.{Script}
use cardano/assets.{from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, Redeemer, ScriptPurpose, Spend,
  Transaction,
}
use contracts_library/dao/types.{
  EndProposal, ProposalDatum, ProposalThresholds, ProposalTimingConfig, Tally,
} as dao
use moiety/court.{validate_effect, validate_receipt}
use moiety/fixtures.{
  court_invalid, court_no, court_yes, key_address, mallory_key, out_ref,
  proposal_policy, tx,
}
use moiety/utils.{script_address}

const poll = "poll-1"

fn data(value: Data) -> Data {
  value
}

fn redeemer(
  purpose: ScriptPurpose,
  value: Data,
) -> Pair<ScriptPurpose, Redeemer> {
  Pair(purpose, value)
}

fn closing_poll(index: Int, name: ByteArray) -> Input {
  Input {
    output_reference: out_ref(7, index),
    output: Output {
      address: script_address(proposal_policy),
      value: from_lovelace(2_000_000) |> assets.add(proposal_policy, name, 1),
      datum: InlineDatum(
        ProposalDatum {
          thresholds: ProposalThresholds {
            create: 1,
            cosign: 1,
            accept: 1,
            vote: 1,
            execute: 1,
          },
          timing_config: ProposalTimingConfig {
            draft_length: 1,
            voting_length: 1,
            tally_length: 1,
          },
          start_time: 0,
          status: Tally { votes: [0, 10, 0] },
          results: [court_yes, court_no, court_invalid],
        },
      ),
      reference_script: None,
    },
  }
}

fn receipt_out(ruling: ByteArray, name: ByteArray) -> Output {
  Output {
    address: script_address(ruling),
    value: from_lovelace(1_500_000) |> assets.add(ruling, name, 1),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The DAO closes the poll declaring `winner`; the ruling `ruling` mints its
/// receipt named `name`.
fn close_tx(
  winner: ByteArray,
  ruling: ByteArray,
  name: ByteArray,
) -> Transaction {
  let input = closing_poll(1, poll)
  Transaction {
    ..tx(),
    inputs: [input],
    mint: from_asset(proposal_policy, poll, -1)
      |> assets.merge(from_asset(ruling, name, 1)),
    outputs: [receipt_out(ruling, name)],
    redeemers: [
      redeemer(
        Spend(input.output_reference),
        data(EndProposal { winner: Some(winner) }),
      ),
    ],
    withdrawals: [Pair(Script(ruling), 0)],
  }
}

test the_winning_ruling_leaves_a_receipt_named_after_the_poll() {
  let t = close_tx(court_no, court_no, poll)
  validate_receipt(proposal_policy, court_no, t) && validate_effect(court_no, t)
}

test a_losing_ruling_cannot_leave_a_receipt() fail {
  validate_receipt(
    proposal_policy,
    court_yes,
    close_tx(court_no, court_yes, poll),
  )
}

test the_receipt_must_be_named_after_the_poll() fail {
  validate_receipt(
    proposal_policy,
    court_no,
    close_tx(court_no, court_no, "other"),
  )
}

test the_receipt_must_stay_at_the_court() fail {
  let t = close_tx(court_no, court_no, poll)
  validate_receipt(
    proposal_policy,
    court_no,
    Transaction {
      ..t,
      outputs: [
        Output {
          ..receipt_out(court_no, poll),
          address: key_address(mallory_key),
        },
      ],
    },
  )
}

test no_receipt_without_a_closing_poll() fail {
  let t = close_tx(court_no, court_no, poll)
  validate_receipt(proposal_policy, court_no, Transaction { ..t, inputs: [] })
}

test one_receipt_per_transaction() fail {
  let t = close_tx(court_no, court_no, poll)
  validate_receipt(
    proposal_policy,
    court_no,
    Transaction { ..t, mint: t.mint |> assets.add(court_no, "second", 1) },
  )
}

/// Two polls closing at once would make the single approval ambiguous (the
/// library's own `am_i_the_winner` rule).
test no_receipt_when_two_polls_close_together() fail {
  let t = close_tx(court_no, court_no, poll)
  let second = closing_poll(2, "poll-2")
  validate_receipt(
    proposal_policy,
    court_no,
    Transaction {
      ..t,
      inputs: [second, ..t.inputs],
      redeemers: [
        redeemer(
          Spend(second.output_reference),
          data(EndProposal { winner: Some(court_no) }),
        ),
        ..t.redeemers
      ],
    },
  )
}

/// The DAO forces the winner's withdraw-0; that withdraw demands the receipt.
test the_effect_refuses_to_run_without_minting_its_receipt() fail {
  let t = close_tx(court_no, court_no, poll)
  validate_effect(
    court_no,
    Transaction { ..t, mint: from_asset(proposal_policy, poll, -1) },
  )
}
