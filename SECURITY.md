# Security

Moiety holds other people's collateral and bonds, so every rule a validator enforces is written down in [`spec/`](spec/README.md) and exercised by a test that builds the transaction the rule refuses, next to a passing control that differs in one field. This page summarises how the protocol was reviewed, what was found, and what is still a stated assumption.

## How to check it

```bash
cd on-chain && aiken check     # 234 tests: 229 unit, 5 property (100 runs each)
just test                      # plus the off-chain suite and the devnet end-to-end runs
```

On the devnet the end-to-end suites submit real transactions to a Yaci node, including transactions the node must refuse (an underpaid fill, a fill after resolution, minting after close, redeeming more than the payout, a sweep before the claim deadline, finalizing before liveness, a dispute after liveness, a dispute whose court poll already existed, a ruling with another poll's receipt, a court seat used outside a dispute).

## Review rounds

The validators went through two adversarial review rounds while being built. Each finding came with a transaction the code accepted; each fix landed with that transaction as a refusing test (`audit_*` in `on-chain/lib/moiety/*.test.ak`).

### Round 1

| Finding | Severity | Fix | Regression test |
|---|---|---|---|
| A dispute could be stamped far in the future, so no court could ever start | High | A dispute is stamped with its own transaction's upper bound | `audit_m01_dispute_fails_stamped_in_the_future` |
| One DAO poll could judge several disputes, so one ruling settled unrelated markets | High | The court poll is created in the disputing transaction, with exactly one assertion in it | `audit_m02_dispute_fails_with_an_existing_poll`, `audit_m02_dispute_fails_for_two_assertions_at_once` |
| Closing a poll without applying its ruling erased the ruling | High | The winning ruling script mints a permanent receipt named after the poll; the ruling is applied from the receipt, by anyone, later | `audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere` |
| Settings changes reached live markets (liveness, bond, pause, treasury) | High (operator) | Every parameter a market depends on is copied into the market at creation; resolution and exits read no Settings | `assert_needs_no_settings`, `sweep_pays_the_market_treasury_even_without_settings` |
| A claimant could choose a bond too large to challenge | High | Every assertion and dispute posts exactly the market's bond | `audit_m05_assert_fails_with_a_bond_above_the_market_bond` |
| Resting orders stayed fillable after resolution | Medium | Fills need the market unresolved and inside its resolution window | `fill_fails_after_the_market_is_resolved` |
| An assertion could leave no time for a court before the deadline | Medium | An assertion must leave liveness plus the court window before the deadline | `audit_m07_assert_fails_without_room_for_a_court` |
| An unpayable address could lock the other side's bond | Low | Proposer and disputer addresses must be well formed | `audit_m08_assert_fails_with_an_unpayable_proposer`, `audit_m08_dispute_fails_with_an_unpayable_disputer` |
| Invalid refunds were charged the fee | Low | Refunds carry no fee: a complete set is always worth one unit | `a_complete_set_refunds_one_unit_after_a_timeout` |
| No minimum resolution or claim windows | Low | Creation requires room for liveness plus a court, and the claim window from Settings | `create_fails_when_the_resolve_window_cannot_fit_a_court`, `create_fails_with_a_short_claim_window` |

### Round 2

| Finding | Severity | Fix | Regression test |
|---|---|---|---|
| The loser of a ruling could split the bonds by leaving the receipt out after the deadline | Medium | Without a receipt shown, bonds split only after the claim deadline; receipts are permanent | `audit_r01_the_loser_cannot_split_by_omitting_the_receipt` |
| Whoever opened the court chose when its poll started, so a ruling could land after the deadline | High | The poll starts with the dispute and must end, plus a liveness window to apply it, before the deadline | `audit_r02_dispute_fails_with_a_poll_starting_later`, `audit_r02_dispute_fails_when_the_court_cannot_rule_in_time` |
| Opening a court needed DAO stake, so honest watchers without stake could not dispute | Medium | The protocol holds a court seat: a DAO stake position owned by the resolver, usable only to open the court of the dispute in the same transaction | `the_seat_opens_the_court_of_the_dispute_in_its_transaction`, `the_seat_refuses_to_open_a_poll_the_dispute_does_not_bind` |
| Disputing one's own false claim was free | Medium | A decided dispute pays the winner its bond plus half of the loser's; the other half goes to the treasury | `a_self_dispute_costs_half_a_bond`, `rule_fails_without_the_treasury_half` |
| The court seat's UTxO could be churned every block to stall disputes | Medium | A deposit into a seat is allowed only once its locks pile up | `nobody_can_churn_a_seat_with_few_locks` |
| Orders could quote another asset than the market's collateral | Low | Fills require the order's collateral to be the market's | `fill_fails_for_an_order_quoting_another_collateral` |
| Settings floors were nominal | Low | Constant floors on bond, liveness and claim window | `create_fails_with_a_bond_below_the_floor`, `create_fails_with_a_liveness_below_the_floor` |

## Assumptions and known limits

- **The court is only as good as its voters.** A poll that ends without a strict winner above the DAO's `execute` threshold leaves no receipt; after the claim deadline both bonds are returned and the market (unresolved past its deadline) refunds every share half a unit.
- **Governance of the court DAO.** The DAO's own Settings (thresholds and phase lengths) are read when a poll is created. Lengthening the phases beyond what a market's court window allows makes new disputes on that market impossible. Markets snapshot their court window; the DAO's Settings are themselves governed with a delay.
- **Information between the outcome and its record.** Once an event has happened but before the market is resolved on-chain, resting orders can still be filled. Makers bound their orders with an expiry; the app and the command-line client default it to the market's close.
- **Settings may disappear.** If the Settings instance is closed, new markets and new shares stop; every exit keeps working, because exits never read Settings.
- **Locked deposits.** Each court receipt keeps about 1.5 ₳ at its ruling script forever; court tokens staked in a seat cannot be withdrawn.
- **The library is pre-release.** ContractsLibrary v0.x and these validators have not been audited by a third party.

## Reporting

Please report issues privately to the repository owner before disclosing them.
