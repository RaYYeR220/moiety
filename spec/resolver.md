# Resolver and Court: Specification

> Contracts: `resolver` (`on-chain/validators/resolver.ak`; logic in
> `on-chain/lib/moiety/resolver.ak`) and `court`
> (`on-chain/validators/court.ak`; logic in `on-chain/lib/moiety/court.ak`),
> helpers in `utils.ak`. Conventions are in [`README.md`](README.md) §5.
> Markets are specified in [`market.md`](market.md).

## 1. Purpose

The resolver is an optimistic oracle that a market adopts by naming
`Script(resolver_hash)` as its `resolver`. Such a market is resolved in one of
two ways:

- **Undisputed.** Anyone **asserts** an outcome and locks the market's bond.
  If nobody disputes it before its liveness window ends, anyone can
  **finalize** it: the market is resolved to the asserted outcome and the
  proposer gets the bond back.
- **Disputed.** Anyone may **dispute** a pending assertion by locking the same
  bond. The dispute is then taken to court: a contracts-library DAO poll whose
  three options are the three court ruling scripts, created in the very
  transaction that **binds** it to the dispute. When the poll is ended with a
  winning ruling script, that script mints a permanent **receipt** named after
  the poll. Anyone can then **rule**: the market is resolved to the receipt's
  ruling, and the side the ruling agrees with takes both bonds.

An assertion that will not finalize or be ruled on is **withdrawn**: its
bonds are graded against the market's recorded outcome, or, for a market
never resolved by its deadline, distributed by the rules of §5.7.

Every parameter of a resolution (bond, liveness, court window, treasury) comes
from the market's datum, where it was copied from Settings at creation. The
resolver and the court read no Settings.

The `resolver` validator has four handlers:

- **mint**: assertion NFTs (`Assert`, `Retire`);
- **spend**: assertion UTxOs (`Dispute`, `BindCourt`, `Finalize`, `Rule`,
  `Withdraw`);
- **withdraw**: the authorization a market relying on the resolver asks for
  (§7);
- **publish**: registration of the resolver's stake credential.

The `court` validator is instantiated three times, once per ruling (§8).

## 2. Parameters

`resolver`:

| Parameter | Type | Meaning |
|---|---|---|
| `market_policy` | `PolicyId` | Policy id of the market NFTs. |
| `proposal_policy` | `PolicyId` | Hash of the DAO proposal validator, also its proposal NFT policy. |
| `court` | `CourtEffects` | `{ yes_wins, no_wins, invalid }`: hashes of the three `court` instances. |

`court`:

| Parameter | Type | Meaning |
|---|---|---|
| `proposal_policy` | `PolicyId` | Hash of the DAO proposal validator, pinned so that no other proposal validator can make a ruling script win. |
| `_ruling` | `Ruling` (= `Outcome`) | Not read by the code. It makes `YesWins`, `NoWins` and `Invalid` three distinct scripts. |

`resolver_hash` is the assertion NFT policy, the payment credential of every
assertion UTxO, and the stake credential of the resolution authorization. A
court instance's hash is its receipt policy, the payment credential of its
receipts, and its stake credential (the DAO effect withdrawal).

## 3. Tokens

**Assertion NFT** `(resolver_hash, id)`, where `id = derive_id(seed)` (28
bytes) for the seed UTxO spent when the assertion is made.

- **Supply.** `Assert` mints exactly `+1` of `derive_id(seed)` with `seed`
  spent in the same transaction, alone under `resolver_hash`. `Retire` accepts
  only burns: every quantity under `resolver_hash` in the mint is negative. An
  id can therefore never be minted twice (I1).
- **Custody.** The NFT is minted into the assertion UTxO at the canonical
  resolver address, alongside nothing but ada. `Dispute` and `BindCourt`
  recreate the UTxO at the same address with the same non-ada value.
  `Finalize`, `Rule` and `Withdraw` require the NFT to be burned. The NFT
  never leaves its assertion UTxO (I1).

**Court receipt** `(r, poll)`, where `r` is one of `court.yes_wins`,
`court.no_wins`, `court.invalid` and `poll` is the asset name of the DAO
proposal NFT of the poll that `r` won.

- **Supply.** Minted only in the transaction that ends that poll with
  `EndProposal { winner: Some(r) }`, exactly one per such transaction (§8). A
  poll ends once, so it has at most one receipt.
- **Custody.** Minted into an output at the canonical address of `r`. The
  court's spend handler refuses every spend, so the receipt stays there
  forever (I6).

## 4. State

### 4.1 Assertion UTxO

- **Address:** the canonical address of `resolver_hash`.
- **Value:** ada and exactly one assertion NFT, nothing else.
- **Datum:** inline `AssertionDatum`. No reference script.

`AssertionDatum` (constructor 0):

| Field | Type | Meaning | Checked at `Assert` |
|---|---|---|---|
| `market` | `MarketId` | The market the assertion is about. | Its market datum names `Script(resolver_hash)` as resolver and has `outcome = None`. |
| `outcome` | `Outcome` | The claimed outcome. | Any. |
| `proposer` | `Address` | Receives the bonds if the assertion stands. | A well-formed address (`utils.well_formed_address`, [`market.md`](market.md) §4.1). |
| `bond` | `Int` (lovelace) | The proposer's bond; a dispute adds the same amount. | Equal to the market's `bond`; the UTxO holds at least `bond` lovelace. |
| `asserted_at` | `Int` (ms) | When the liveness window starts. | Equal to `upper` of the asserting transaction. |
| `liveness_end` | `Int` (ms) | Disputes are accepted by this instant; finalization after it. | Equal to `upper + liveness` (the market's `liveness`), and `liveness_end + court_window <= resolve_deadline` (the market's). |
| `status` | `AssertionStatus` | Dispute state. | `Pending`. |

`AssertionStatus`:

| Constructor | Fields | Meaning |
|---|---|---|
| `Pending` (0) | none | Not disputed. |
| `Disputed` (1) | `disputer: Address`, `disputed_at: Int` (ms), `court: Option<AssetName>` | Disputed by `disputer` (a well-formed address), who receives the bonds if the assertion falls; `disputed_at` is the upper bound of the disputing transaction; `court` is the asset name of the bound DAO poll's NFT, once bound. |

Only `status` ever changes; the other six fields are fixed at `Assert` (I2).

### 4.2 Receipt UTxO

An output at the canonical address of a court instance `r`, holding one
`(r, poll)` token. Its datum and its other contents are not checked. It can
never be spent.

### 4.3 Redeemers

| Purpose | Type | Redeemer | Fields |
|---|---|---|---|
| resolver mint | `ResolverMint` | `Assert` (0) | `seed: OutputReference`, `output_index: Int` (index of the new assertion UTxO) |
| resolver mint | `ResolverMint` | `Retire` (1) | none |
| resolver spend | `AssertionSpend` | `Dispute` (0) | `output_index: Int` (index of the continuation) |
| resolver spend | `AssertionSpend` | `BindCourt` (1) | `proposal: AssetName` (the new poll's NFT name), `output_index: Int` |
| resolver spend | `AssertionSpend` | `Finalize` (2) | none |
| resolver spend | `AssertionSpend` | `Rule` (3) | none |
| resolver spend | `AssertionSpend` | `Withdraw` (4) | none |
| resolver withdraw, resolver publish | any `Data` | ignored | |
| court mint, withdraw, spend, publish | any `Data` | ignored | |

### 4.4 State machine

```mermaid
stateDiagram-v2
    [*] --> Pending: Assert (market bond locked)
    Pending --> Disputed: Dispute (market unresolved, ends by liveness_end)
    Disputed --> Bound: BindCourt (poll created in the same transaction)
    Pending --> [*]: Finalize (starts after liveness_end, market resolved to the claim)
    Bound --> [*]: Rule (court receipt referenced, market resolved to the ruling)
    Pending --> [*]: Withdraw
    Disputed --> [*]: Withdraw
    Bound --> [*]: Withdraw
```

`Disputed` is `Disputed { court: None }` and `Bound` is
`Disputed { court: Some(poll) }`. `Withdraw` applies in any state once the
market has an outcome, or, for a market without one, in a transaction that
starts after its `resolve_deadline` (§5.7). Every terminal transition burns
the assertion NFT and pays out the UTxO's lovelace (§6).

### 4.5 Definitions

For an assertion input spent in a transaction:

- `id` is the name of the input's only token under `resolver_hash`. The spend
  fails unless the input holds exactly one token under `resolver_hash`, with
  quantity 1.
- `held` is the input's lovelace.
- `tag` is the input's own output reference. Bond payouts are tagged
  payments (README §5.2) with this tag, except forfeits to the treasury,
  which use `ForfeitOf { assertion: id }`.
- `retired` holds when the transaction mints exactly `−1` of
  `(resolver_hash, id)`.
- `terms` is the market datum of `datum.market`, read from the reference
  inputs with `find_market` ([`market.md`](market.md) §5.3), where an action
  reads it.
- the **continuation** at `output_index` is the output at that index; it must
  have an inline datum decoding as `AssertionDatum`, no reference script, the
  same address as the input, and the same non-ada value as the input.
- `resolved_to(m)`: take the first transaction input whose payment credential
  is `Script(market_policy)` and which holds exactly one `(market_policy, m)`
  token. If it is spent with a redeemer, that redeemer must decode as
  `Resolve { outcome, .. }` and `resolved_to(m) = Some(outcome)`. Otherwise
  (no such input, or no redeemer) `resolved_to(m) = None`.
- `receipt_ruling(poll)`: `Some(YesWins)` if some reference input has payment
  credential `Script(court.yes_wins)` and holds exactly one
  `(court.yes_wins, poll)` token; otherwise `Some(NoWins)` likewise for
  `court.no_wins`; otherwise `Some(Invalid)` likewise for `court.invalid`;
  otherwise `None`.
- `winner(o)` is `proposer` if `o = datum.outcome`, and the `disputer`
  otherwise.

## 5. Transactions

### 5.1 Assert

**Scripts executed:** `resolver` mint handler, `Assert { seed, output_index }`.

| | |
|---|---|
| **Inputs** | The UTxO `seed`. Any others (the bond). |
| **Reference inputs** | The market UTxO of `datum.market`. |
| **Mint** | Under `resolver_hash`: exactly `(derive_id(seed), +1)`, nothing else. |
| **Outputs** | At `output_index`: the canonical resolver address; value = ada plus exactly the new NFT, with at least `bond` lovelace; inline `AssertionDatum` satisfying §4.1; no reference script. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may assert; `proposer` is not checked beyond being well formed. |
| **Validity range** | Starts from the market's `close_time`; `upper` finite (it becomes `asserted_at`). |
| **Constraints** | `terms.resolver = Script(resolver_hash)`; `terms.outcome = None`; `status = Pending`; `bond = terms.bond`; `asserted_at = upper`; `liveness_end = upper + terms.liveness`; `liveness_end + terms.court_window <= terms.resolve_deadline`; `proposer` well formed. |

Settings is not read, so `paused` has no effect. Any number of assertions may
exist for one market, with any claims.

### 5.2 Dispute

**Scripts executed:** `resolver` spend handler, `Dispute { output_index }`.

| | |
|---|---|
| **Inputs** | The assertion, with `status = Pending`. |
| **Reference inputs** | The market UTxO of `datum.market`. |
| **Mint** | None required. |
| **Outputs** | The continuation at `output_index` (§4.5): datum equal to the spent datum except `status = Disputed { disputer, disputed_at, court: None }`; lovelace at least `held + bond`. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may dispute. |
| **Validity range** | Ends by `liveness_end`; `disputed_at = upper`. |
| **Constraints** | `terms.outcome = None`; `disputer` is a well-formed address. |

### 5.3 Bind the court

The poll that will judge the dispute is created in this transaction, under the
DAO's own proposal-creation rules, and bound to the dispute.

**Scripts executed:** `resolver` spend handler,
`BindCourt { proposal, output_index }`; the DAO proposal validator, mint
(`MintProposal`); the DAO stake validator, spend (`CreateProposal`), with
whatever authorization the stake position's owner requires (the library's
`docs/dao/spec.md` §5.f).

| | |
|---|---|
| **Inputs** | The assertion, with `status = Disputed { disputer, disputed_at, court: None }`; it is the only input in the transaction whose payment credential is `Script(resolver_hash)`. The DAO stake position creating the poll. |
| **Reference inputs** | Whatever the DAO's proposal creation reads (its settings). None read by the resolver. |
| **Mint** | `+1` of `(proposal_policy, proposal)`: the new poll's NFT. |
| **Outputs** | The continuation at `output_index`: datum equal to the spent datum except `status = Disputed { disputer, disputed_at, court: Some(proposal) }`; lovelace at least `held`. The **poll**: the first output whose payment credential is `Script(proposal_policy)` and which holds exactly one `(proposal_policy, proposal)` token, with an inline datum decoding as the DAO's `ProposalDatum`. |
| **Withdrawals** | None required by the resolver. |
| **Signatories** | None required by the resolver. |
| **Validity range** | No resolver constraint. |
| **Constraints** | The poll's `status` is `Draft { .. }`; its `results` are exactly `[court.yes_wins, court.no_wins, court.invalid]`; its `start_time >= disputed_at`. |

The DAO sets a new poll's `start_time` to the upper bound of the transaction
that creates it, so here `start_time` is this transaction's upper bound. A
court is bound once (`BindCourt` requires `court = None`), and since the poll
is minted in the binding transaction, which spends only one assertion, a poll
judges exactly one dispute.

### 5.4 Finalize

An undisputed assertion past its liveness window resolves its market.

**Scripts executed:** `resolver` spend handler (`Finalize`) for the
assertion; `resolver` mint handler (`Retire`); `market` spend handler
(`Resolve { outcome, output_index }`); `resolver` withdraw handler (§7).

| | |
|---|---|
| **Inputs** | The assertion, `status = Pending`; the market UTxO of `datum.market`. |
| **Reference inputs** | None read by the resolver. |
| **Mint** | `−1` of `(resolver_hash, id)`; only burns under `resolver_hash`. |
| **Outputs** | A tagged payment to `proposer` with `tag`, at least `held` lovelace; the market continuation ([`market.md`](market.md) §5.2). |
| **Withdrawals** | `Script(resolver_hash)` (withdraw-0), required by the market. |
| **Signatories** | None required. Anyone may finalize. |
| **Validity range** | Starts after `liveness_end` (resolver); starts from `close_time` and ends by `resolve_deadline` (market). |
| **Constraints** | `retired`; `resolved_to(datum.market) = Some(datum.outcome)`. |

### 5.5 Close the poll: the court receipt

The DAO ends the poll; if a ruling script wins, it leaves its receipt. No
resolver script runs.

**Scripts executed:** the DAO proposal validator, spend
(`EndProposal { winner }`) and mint (`BurnProposal`). If
`winner = Some(r)`: the court instance `r`, withdraw and mint (§8).

| | |
|---|---|
| **Inputs** | The poll: the only input in the transaction whose payment credential is `Script(proposal_policy)` and which holds an NFT under `proposal_policy`, spent with `EndProposal { winner: Some(r) }`. |
| **Reference inputs** | None read by the court. |
| **Mint** | `−1` of the poll's NFT (DAO); `+1` of `(r, poll)`, the only token minted under `r`, where `poll` is the poll's NFT name. |
| **Outputs** | An output at the canonical address of `r` holding the receipt `(r, poll)`. |
| **Withdrawals** | `Script(r)`, required by the DAO for the declared winner. |
| **Signatories** | None required by the court. Anyone may close a poll (DAO). |
| **Validity range** | Starts from the poll's `start_time + draft_length + voting_length + tally_length` (DAO). |
| **Constraints** | The DAO checks the declared winner against the tally and the `execute` threshold. |

A poll ended with `winner = None` (a tie, no votes, or a winner below the
`execute` threshold) leaves no receipt; so does a poll rejected in its draft
phase.

### 5.6 Rule

The court's receipt resolves the market. The poll may have been closed by any
earlier transaction.

**Scripts executed:** `resolver` spend handler (`Rule`) for the assertion;
`resolver` mint handler (`Retire`); `market` spend handler
(`Resolve { outcome: ruling, output_index }`); `resolver` withdraw handler
(§7).

| | |
|---|---|
| **Inputs** | The assertion, `status = Disputed { disputer, court: Some(poll), .. }`; the market UTxO of `datum.market`. |
| **Reference inputs** | The receipt of `poll` (§4.5, `receipt_ruling`). |
| **Mint** | `−1` of `(resolver_hash, id)`; only burns under `resolver_hash`. |
| **Outputs** | A tagged payment to `winner(ruling)` with `tag`, at least `held` lovelace; the market continuation. |
| **Withdrawals** | `Script(resolver_hash)`, required by the market. |
| **Signatories** | None required. Anyone may rule. |
| **Validity range** | Starts from `close_time` and ends by `resolve_deadline` (market). |
| **Constraints** | `receipt_ruling(poll) = Some(ruling)`; `retired`; `resolved_to(datum.market) = Some(ruling)`. |

### 5.7 Withdraw

Concludes an assertion that will not finalize or be ruled on.

**Scripts executed:** `resolver` spend handler (`Withdraw`); `resolver` mint
handler (`Retire`).

| | |
|---|---|
| **Inputs** | The assertion, in any status. |
| **Reference inputs** | The market UTxO of `datum.market`; in the court-bound case below, optionally the poll's receipt. |
| **Mint** | `−1` of `(resolver_hash, id)`; only burns under `resolver_hash`. |
| **Outputs** | Per the table below (lovelace amounts, tagged payments). |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may withdraw. |
| **Validity range** | If `terms.outcome = None`: starts after `resolve_deadline`. Otherwise any. |
| **Constraints** | `retired`, and the table below. |

| `terms.outcome` | Assertion `status` | Condition | Required payments |
|---|---|---|---|
| `Some(o)` | `Pending` | `o = datum.outcome` | `proposer`: at least `held`, tag `tag` |
| `Some(o)` | `Pending` | `o ≠ datum.outcome` | the market's `treasury`: at least `held`, tag `ForfeitOf { assertion: id }` |
| `Some(o)` | `Disputed { .. }` | | `winner(o)`: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Pending` | | `proposer`: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Disputed { court: None, .. }` | | `proposer`: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Disputed { court: Some(poll), .. }` | `receipt_ruling(poll) = Some(r)` | `winner(r)`: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Disputed { court: Some(poll), .. }` | `receipt_ruling(poll) = None`, `disputer = proposer` | that address: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Disputed { court: Some(poll), .. }` | `receipt_ruling(poll) = None`, `disputer ≠ proposer` | `disputer`: at least `bond`; `proposer`: at least `held − bond`; both tag `tag` |
| `None`, range does not start after `resolve_deadline` | any | | refused |

`receipt_ruling` looks only at the reference inputs of the withdrawing
transaction.

### 5.8 Register the stake credentials

A withdrawal from a script credential needs that credential registered. The
publish handlers of `resolver` and `court` accept a `RegisterCredential`
certificate and refuse every other certificate (unregistration, delegation of
any kind).

| | |
|---|---|
| **Certificates** | `RegisterCredential` for `Script(resolver_hash)`, and for each of the three court instances. |
| **Scripts executed** | The publish handler of the script concerned, when the ledger requires its witness. |
| **Constraints** | Only `RegisterCredential` is accepted. |

## 6. Bond payouts

Every terminal action burns the assertion NFT and pays the assertion UTxO's
whole lovelace (`held`) as tagged payments:

| Action | Who receives `held` |
|---|---|
| `Finalize` | `proposer` |
| `Rule` | `winner(ruling)` |
| `Withdraw`, market resolved to `o` | `Pending`: `proposer` if the claim is right, else the market's treasury. `Disputed`: `winner(o)`. |
| `Withdraw`, unresolved past the deadline, `Pending` | `proposer` |
| `Withdraw`, unresolved past the deadline, disputed without a court | `proposer` |
| `Withdraw`, unresolved past the deadline, court bound, receipt referenced | `winner(ruling)` |
| `Withdraw`, unresolved past the deadline, court bound, no receipt referenced | each party its own: `disputer` `bond`, `proposer` the rest (one payment if they are the same address) |

`held` is the proposer's bond plus the asserting transaction's extra ada and,
once disputed, the disputer's bond and any extra ada added by `Dispute` or
`BindCourt`.

## 7. Resolution authorization (withdraw-0)

A market whose `resolver` is `Script(resolver_hash)` asks only for a
withdrawal keyed by `Script(resolver_hash)` ([`market.md`](market.md) §5.2).
The resolver's withdraw handler (`validate_authorization`) approves a
transaction only if every such market resolved in it is backed by an
assertion of the same market concluding in the same transaction:

- **relying** is the list of market ids of the transaction inputs whose
  payment credential is `Script(market_policy)` and whose inline datum (which
  must decode as `MarketDatum`) names `Script(resolver_hash)` as resolver.
  Each such input must hold exactly one token under `market_policy`, with
  quantity 1; its name is the market id.
- **concluding** is the list of `datum.market` of the transaction inputs whose
  payment credential is `Script(resolver_hash)` and which are spent with
  `Finalize` or `Rule`. Every input at `Script(resolver_hash)` must have a
  spend redeemer decoding as `AssertionSpend`, and those spent with `Finalize`
  or `Rule` an inline datum decoding as `AssertionDatum`.
- The handler approves when **relying** is not empty and every market in
  **relying** is in **concluding**.

The handler does not check outcomes: each concluding assertion's own spend
handler requires its market to be resolved to the assertion's claim
(`Finalize`) or to the court's ruling (`Rule`). Since one withdrawal satisfies
every check for the credential in the transaction, this per-market rule is
what stops one assertion from authorizing the resolution of other markets.

## 8. Court ruling scripts

Each `court(proposal_policy, ruling)` instance `r` is a contracts-library DAO
effect script with four handlers:

- **mint** (`court.validate_receipt`) accepts when all of the following hold:
  - `am_i_the_winner(proposal_policy, r, tx)` (contracts-library): exactly
    one transaction input has an NFT under `proposal_policy` and payment
    credential `Script(proposal_policy)`, and it is spent with
    `EndProposal { winner: Some(r) }`;
  - that input (the closing poll) holds exactly one token under
    `proposal_policy`, with quantity 1; its name is `poll`;
  - the transaction mints exactly one token under `r`: `(poll, +1)`;
  - some output at the canonical address of `r` holds exactly one
    `(r, poll)` token.
- **withdraw** (`court.validate_effect`): the credential is `Script(r)`, and
  the transaction mints exactly one token under `r`, with quantity 1. The mint
  handler, which then runs, checks the rest.
- **spend**: refuses every spend. Receipts, and anything else sent to a court
  address, stay there forever.
- **publish**: accepts only `RegisterCredential` (§5.8).

The DAO's `EndProposal` requires the declared winner's withdrawal, and the
winner's withdraw handler requires the receipt mint, so every poll ended with
a ruling script as winner leaves that script's receipt, named after the poll,
at that script's address. A poll that serves as a court has
`results = [court.yes_wins, court.no_wins, court.invalid]` (checked by
`BindCourt`), so option 0 stands for `YesWins`, option 1 for `NoWins` and
option 2 for `Invalid`.

## 9. Timing

| Step | Window |
|---|---|
| `Assert` | starts from `close_time`; `asserted_at = upper`; `liveness_end = upper + liveness`; `liveness_end + court_window <= resolve_deadline` |
| `Dispute` | ends by `liveness_end`; `disputed_at = upper`; market unresolved |
| `BindCourt` | any time; the poll's `start_time` (this transaction's upper bound) `>= disputed_at` |
| Close the poll (DAO) | starts from `start_time + draft_length + voting_length + tally_length` |
| `Finalize` | starts after `liveness_end`; ends by `resolve_deadline` (market) |
| `Rule` | ends by `resolve_deadline` (market), once the receipt exists |
| `Withdraw`, market unresolved | starts after `resolve_deadline` |
| `Withdraw`, market resolved | any time |

The market reserves `court_window` between the latest possible `liveness_end`
and `resolve_deadline`. A ruling reaches the market only if the court is bound
and its poll is closed with a winner early enough for `Rule` to end by
`resolve_deadline`. Settings documents `court_window` as at least the DAO's
`draft_length + voting_length + tally_length`; the resolver compares neither
`court_window` nor the poll's timing with the DAO's settings or with
`resolve_deadline`. A receipt that appears after `resolve_deadline` no longer
resolves the market, which settles as `Invalid`, but it still decides the
bonds through `Withdraw`.

## 10. Invariants

| # | Invariant | Tests |
|---|---|---|
| I1 | **Assertion NFT uniqueness and custody.** An assertion NFT is minted once, from a spent seed, into a UTxO at the canonical resolver address holding only ada and the NFT; it never leaves that UTxO, and every terminal action burns it. `Retire` only burns. | `assert_an_outcome_with_the_market_bond`, `assert_fails_at_a_franken_address`, `assert_fails_with_dust_in_the_assertion`, `retire_only_burns`, `retire_cannot_mint`, `finalize_fails_keeping_the_nft`, `withdraw_fails_without_burning_the_nft` |
| I2 | **Claim integrity.** `bond` equals the market's bond, `asserted_at` the asserting transaction's upper bound, and `liveness_end` that bound plus the market's liveness. `market`, `outcome`, `proposer`, `bond`, `asserted_at` and `liveness_end` never change; `Dispute` and `BindCourt` change only `status`. | `audit_m05_assert_fails_with_a_bond_above_the_market_bond`, `assert_fails_below_the_market_bond`, `assert_fails_backdated`, `assert_fails_postdated`, `assert_fails_with_a_short_liveness`, `dispute_fails_rewriting_the_claim`, `dispute_fails_binding_a_court_at_once` |
| I3 | **Admission.** An assertion is made only for an unresolved market that names the resolver, by a transaction starting from `close_time`, as `Pending`, with the bond locked in the UTxO, a well-formed proposer, and `liveness_end + court_window <= resolve_deadline`. Settings is not read. | `assert_needs_no_settings`, `assert_fails_without_locking_the_bond`, `audit_m07_assert_fails_without_room_for_a_court`, `assert_with_exactly_enough_room_for_a_court`, `assert_fails_for_a_market_resolved_by_a_key`, `assert_fails_for_a_resolved_market`, `assert_fails_before_close`, `assert_fails_already_disputed`, `audit_m08_assert_fails_with_an_unpayable_proposer` |
| I4 | **Dispute.** Only a `Pending` assertion of an unresolved market is disputed, by a transaction ending by `liveness_end`, adding at least `bond` lovelace, stamped `disputed_at = upper`, by a well-formed disputer, with no court yet. | `dispute_matches_the_bond`, `audit_m01_dispute_fails_stamped_in_the_future`, `dispute_fails_backdated`, `dispute_fails_after_liveness`, `dispute_fails_without_a_matching_bond`, `dispute_fails_after_the_market_is_resolved`, `audit_m08_dispute_fails_with_an_unpayable_disputer`, `a_disputed_assertion_cannot_be_disputed_again` |
| I5 | **Court binding.** A court is bound once, to one disputed assertion, and only to a poll minted in the binding transaction, in `Draft`, with options exactly the three ruling scripts in the order `YesWins`, `NoWins`, `Invalid` and `start_time >= disputed_at`. No other assertion is spent in that transaction. | `bind_a_poll_opened_in_the_same_transaction`, `audit_m02_bind_fails_with_an_existing_poll`, `audit_m02_bind_fails_for_two_disputes_at_once`, `bind_fails_with_options_in_another_order`, `bind_fails_with_a_poll_older_than_the_dispute`, `bind_fails_with_a_poll_already_voting`, `bind_fails_naming_another_poll`, `bind_fails_for_a_pending_assertion`, `bind_fails_twice` |
| I6 | **Court receipts.** A receipt `(r, poll)` is minted only by the winning ruling script `r` of the single poll closing in the transaction, exactly one, named after that poll, into `r`'s canonical address, where it stays forever; the winning script's withdrawal cannot run without minting it. | `the_winning_ruling_leaves_a_receipt_named_after_the_poll`, `a_losing_ruling_cannot_leave_a_receipt`, `the_receipt_must_be_named_after_the_poll`, `the_receipt_must_stay_at_the_court`, `no_receipt_without_a_closing_poll`, `one_receipt_per_transaction`, `no_receipt_when_two_polls_close_together`, `the_effect_refuses_to_run_without_minting_its_receipt` (the court's refusal to spend: no test) |
| I7 | **Finalize.** Only a `Pending` assertion finalizes, strictly after `liveness_end`, in a transaction that resolves its market to its claim; the proposer receives `held`. | `finalize_after_liveness_returns_the_bond`, `finalize_fails_at_the_end_of_liveness`, `finalize_fails_resolving_the_market_differently`, `finalize_fails_without_resolving_the_market`, `finalize_fails_paying_someone_else`, `finalize_fails_for_a_disputed_assertion` |
| I8 | **Rule.** Only an assertion with a bound court is ruled on, on the evidence of that poll's receipt at a ruling script's address; the market is resolved to the ruling and `winner(ruling)` receives `held`. Ending the poll in another transaction does not prevent it. | `the_court_upholds_the_claim_and_pays_the_proposer`, `the_court_overturns_the_claim_and_pays_the_disputer`, `an_invalid_ruling_pays_the_disputer`, `audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere`, `rule_fails_paying_the_losing_party`, `rule_fails_resolving_against_the_ruling`, `rule_fails_without_a_receipt`, `rule_fails_with_the_receipt_of_another_poll`, `rule_fails_with_a_receipt_away_from_its_court`, `rule_fails_before_a_court_is_bound` |
| I9 | **Withdraw.** A withdrawal follows the table of §5.7: graded on the recorded outcome when the market is resolved; after an unresolved deadline, the proposer keeps the bonds of an undisputed claim and of a dispute never taken to court, a referenced receipt decides, and otherwise each side takes its own bond back. It is refused for an unresolved market before the deadline. | `a_right_but_late_claim_gets_its_bond_back`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury`, `a_wrong_claim_cannot_reclaim_its_bond`, `a_dispute_settled_elsewhere_pays_whoever_was_right`, `an_unfinalized_claim_gets_its_bond_back_after_the_deadline`, `audit_m07_a_dispute_never_taken_to_court_pays_the_proposer`, `audit_m07_the_disputer_cannot_take_back_an_unused_dispute`, `a_court_that_never_ruled_returns_each_bond`, `a_ruling_nobody_applied_still_decides_the_bonds`, `a_ruling_nobody_applied_cannot_be_ignored_by_its_loser`, `withdraw_fails_before_the_deadline_while_unsettled` |
| I10 | **Bonds are paid out whole, under the assertion's own tag.** Every terminal action pays `held` in full to the parties of §6, as tagged payments whose tag is the assertion's output reference (or `ForfeitOf { assertion: id }` to the market's treasury). Two parties at the same address are paid through one check. | `finalize_fails_paying_someone_else`, `rule_fails_paying_the_losing_party`, `a_wrong_claim_cannot_reclaim_its_bond`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury`, `a_court_that_never_ruled_returns_each_bond` (same-address case and two assertions in one transaction: no test) |
| I11 | **Resolution authorization.** The resolver's withdrawal approves a transaction only if at least one market in it relies on the resolver and every relying market has an assertion of its own concluding with `Finalize` or `Rule` in the same transaction. | `authorizes_a_market_backed_by_a_finalizing_assertion`, `refuses_a_market_without_an_assertion`, `refuses_when_the_assertion_is_only_disputed`, `refuses_a_second_market_riding_on_one_assertion`, `refuses_when_nothing_relies_on_it`, `refuses_a_transaction_with_only_key_resolved_markets` |
| I12 | **Stake credentials.** The resolver's and the court instances' stake credentials can be registered, never unregistered or delegated. | `the_stake_credential_can_be_registered`, `the_stake_credential_can_never_be_deregistered` |
| I13 | **No Settings.** No resolver or court handler reads Settings: bond, liveness, court window and treasury come from the market. | `assert_needs_no_settings`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury` |
| I14 | **Composability.** Each handler asserts only about its own input and continuation, its own mint, the market input or reference input of the assertion's market, the poll it creates or the receipt it references, the tagged payments, the validity range, and (withdraw handler) the market and assertion inputs of the transaction. `BindCourt` additionally requires that no other resolver input is spent alongside. None asserts the number of other inputs or outputs, or unrelated value. | by construction |

## 11. Threat model

Attacker goals as in [`market.md`](market.md) §7: steal, block others, halt,
block use, slow down.

| Attack | Goal | Mitigation | Tests |
|---|---|---|---|
| Resolve a market that relies on the resolver without any assertion, or with one that is only being disputed. | steal | The withdraw handler requires a `Finalize` or `Rule` of an assertion of the same market (I11). | `refuses_a_market_without_an_assertion`, `refuses_when_the_assertion_is_only_disputed` |
| "One withdraw-0 satisfies every check": a second market rides along on one assertion's finalization. | steal | Every relying market needs its own concluding assertion (I11). | `refuses_a_second_market_riding_on_one_assertion` |
| Use the resolver's withdrawal in a transaction where no market relies on it, to satisfy some other check that names the resolver. | steal | The handler refuses when no relying market is present (I11). | `refuses_when_nothing_relies_on_it`, `refuses_a_transaction_with_only_key_resolved_markets` |
| Finalize while resolving the market to another outcome, without resolving it, or for a disputed assertion. | steal | `Finalize` requires `Pending` and `resolved_to(market) = Some(claim)` (I7). | `finalize_fails_resolving_the_market_differently`, `finalize_fails_without_resolving_the_market`, `finalize_fails_for_a_disputed_assertion` |
| Whale bond: assert with a bond no honest disputer can match. | block others | The bond equals the market's bond exactly (I2). | `audit_m05_assert_fails_with_a_bond_above_the_market_bond` |
| Wrong end of the validity window: backdate or postdate an assertion; stamp a dispute in the past, or far in the future so that no court can be bound; finalize at the very end of liveness; dispute after liveness; assert before close. | steal, block others | `asserted_at` and `disputed_at` equal the transaction's upper bound; `Dispute` ends by `liveness_end`; `Finalize` starts after it; `Assert` starts from `close_time` (I2–I4, I7). | `assert_fails_backdated`, `assert_fails_postdated`, `dispute_fails_backdated`, `audit_m01_dispute_fails_stamped_in_the_future`, `finalize_fails_at_the_end_of_liveness`, `dispute_fails_after_liveness`, `assert_fails_before_close` |
| An assertion that leaves no room for a court, so that any dispute ends in `Invalid`. | halt | `liveness_end + court_window <= resolve_deadline` (I3). | `audit_m07_assert_fails_without_room_for_a_court`, `assert_with_exactly_enough_room_for_a_court` |
| A dispute never taken to court, as a free path to `Invalid` with both bonds returned. | halt, steal | After the deadline, a dispute without a court leaves both bonds to the proposer (I9). | `audit_m07_a_dispute_never_taken_to_court_pays_the_proposer`, `audit_m07_the_disputer_cannot_take_back_an_unused_dispute` |
| Unpayable addresses: name a proposer or disputer that no output can be built to, locking the other side's winnings. | steal, block use | Both must be well-formed addresses (I3, I4). | `audit_m08_assert_fails_with_an_unpayable_proposer`, `audit_m08_dispute_fails_with_an_unpayable_disputer` |
| Resolution/refund race: withdraw bonds as "never settled" while the market can still be resolved. | steal | An unresolved market's assertions are withdrawn only by a transaction starting after `resolve_deadline`; resolution ends by it (I9, [`market.md`](market.md) I11). | `withdraw_fails_before_the_deadline_while_unsettled`, `resolve_fails_after_the_deadline` |
| Late dispute: after the market is resolved, dispute a wrong pending claim to take its bond instead of the treasury. | steal | `Dispute` requires the market unresolved (I4). | `dispute_fails_after_the_market_is_resolved` |
| Cheap disputes. | steal | A dispute adds at least `bond` (I4). | `dispute_fails_without_a_matching_bond` |
| Datum hijacking: change the claim, the proposer or the bond while disputing or binding. | steal | Continuations equal the spent datum except `status` (I2). | `dispute_fails_rewriting_the_claim` |
| Bind a court at dispute time, bind a second court, or dispute twice. | steal | `Dispute` produces `court: None` and requires `Pending`; `BindCourt` requires `court: None` (I4, I5). | `dispute_fails_binding_a_court_at_once`, `bind_fails_twice`, `a_disputed_assertion_cannot_be_disputed_again` |
| Bind a pre-existing poll (staged in advance, or opened for another market), or one poll to two disputes, so that one ruling settles another market. | steal | The poll must be minted in the binding transaction, which spends exactly one assertion (I5). | `audit_m02_bind_fails_with_an_existing_poll`, `audit_m02_bind_fails_for_two_disputes_at_once` |
| Bind a poll whose options are reordered, so that the voters' choice maps to another ruling; a poll already voting; a poll older than the dispute; another poll than the one named. | steal | Exact `results` order, `Draft` status, `start_time >= disputed_at`, the named NFT (I5). | `bind_fails_with_options_in_another_order`, `bind_fails_with_a_poll_already_voting`, `bind_fails_with_a_poll_older_than_the_dispute`, `bind_fails_naming_another_poll` |
| Snipe the court: end the poll in a transaction that does not apply the ruling, so that it can never be applied. | halt, steal | The ruling is a permanent receipt minted whenever the poll ends with a winner; `Rule` reads it at any later time (I6, I8). | `audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere`, `the_effect_refuses_to_run_without_minting_its_receipt` |
| Forge a ruling: mint a receipt for a losing option, for another poll, outside a poll closure, twice, or move a receipt away from its court. | steal | §8 (I6); `Rule` looks for the receipt only at the ruling scripts' addresses (I8). | `a_losing_ruling_cannot_leave_a_receipt`, `the_receipt_must_be_named_after_the_poll`, `no_receipt_without_a_closing_poll`, `one_receipt_per_transaction`, `no_receipt_when_two_polls_close_together`, `the_receipt_must_stay_at_the_court`, `rule_fails_with_a_receipt_away_from_its_court`, `rule_fails_with_the_receipt_of_another_poll` |
| Rule against the ruling, pay the losing party, rule without a receipt, or before a court is bound. | steal | §5.6 (I8). | `rule_fails_resolving_against_the_ruling`, `rule_fails_paying_the_losing_party`, `rule_fails_without_a_receipt`, `rule_fails_before_a_court_is_bound` |
| The loser of a ruling nobody applied takes their bond back after the deadline. | steal | With the receipt among the reference inputs, the ruling decides the bonds (I9). | `a_ruling_nobody_applied_still_decides_the_bonds`, `a_ruling_nobody_applied_cannot_be_ignored_by_its_loser` |
| Double satisfaction of bond payouts: one output counted for two assertions, or for both parties of one. | steal | Payouts are tagged with the assertion's own output reference (unique) or `ForfeitOf { assertion: id }`; parties at the same address are paid through one check (I10). | `a_court_that_never_ruled_returns_each_bond` |
| Mint an assertion NFT without an assertion, or keep the NFT when concluding. | steal | I1. | `retire_cannot_mint`, `finalize_fails_keeping_the_nft`, `withdraw_fails_without_burning_the_nft` |
| Franken address or token dust on an assertion UTxO. | steal, block use | Canonical address and exact value at `Assert`; continuations keep address and non-ada value, without a reference script (I1). | `assert_fails_at_a_franken_address`, `assert_fails_with_dust_in_the_assertion` |
| Assert on a market that does not use the resolver, or that is already resolved. | steal | I3. | `assert_fails_for_a_market_resolved_by_a_key`, `assert_fails_for_a_resolved_market` |
| Settings tampering by the operator: change the bond, liveness, court window or treasury of live markets, or pause or close Settings to block assertions and resolutions. | steal, halt | Nothing in the resolver or the court reads Settings; the values come from the market, fixed at its creation (I13). | `assert_needs_no_settings`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury` |
| Nobody finalizes and no court rules. | halt | After `resolve_deadline` every assertion can be withdrawn (I9) and the market settles as `Invalid` ([`shares.md`](shares.md) I6). | `an_unfinalized_claim_gets_its_bond_back_after_the_deadline`, `timeout_refunds_after_the_deadline` |
| Unregister the resolver's or a court's stake credential so that its withdraw-0 becomes impossible. | block use | The publish handlers accept only registration (I12). | `the_stake_credential_can_never_be_deregistered` |
| Contention on one assertion UTxO. | slow down | Each assertion is its own UTxO, and any number can exist per market. | by construction |

## 12. Assumptions and known limits

- **Registered stake credentials.** `Script(resolver_hash)` must be
  registered before the first `Finalize` or `Rule`, and each court instance
  before a poll naming it as winner can be ended. Their deposits stay locked:
  unregistration is refused.
- **Opening a court is a DAO action.** `BindCourt` needs the poll to be
  created in the same transaction, which the DAO allows only to a stake
  position holding at least the DAO's `create` threshold, with its owner's
  authorization. A disputer who cannot open a court, alone or with a staker's
  help, loses both bonds to the proposer after the deadline. The DAO must then
  accept the draft and vote; a poll that is rejected, tied, or below the
  `execute` threshold leaves no receipt.
- **The court must fit in `court_window`.** `court_window` is a Settings
  value copied into the market. The resolver does not compare it with the
  DAO's phase lengths, does not bound when `BindCourt` happens, and does not
  compare the poll's timing with `resolve_deadline` (§9).
- **Late rulings.** A receipt minted after `resolve_deadline` decides the
  bonds but not the market, which settles as `Invalid`.
- **Several assertions per market.** Any number of assertions, with any
  claims, may coexist. The first to conclude resolves the market; the others
  are then withdrawn and graded against that outcome. An undisputed false
  claim finalizes: watchers must dispute within the liveness window.
- **Finalization has a deadline.** An undisputed assertion must be finalized
  by `resolve_deadline`. If nobody does, the market settles as `Invalid` and
  the proposer withdraws the bond.
- **Payout addresses are well formed, not checked further.** `proposer` and
  `disputer` must have 28-byte credentials and no stake pointer, but their
  spending conditions are not examined. Payouts carry an inline datum (the
  tag); an address whose script cannot accept such an output makes the payout
  unspendable. The same holds for the market's treasury.
- **Extra ada** added beyond the bonds travels with `held` to whoever is
  paid; when each side takes back its own bond, it goes to the proposer.
- **Receipts are permanent.** The ada in a receipt UTxO, supplied by whoever
  ends the poll, is locked for good, as is anything sent to a court address.
- **Authorizations inherited by other contracts.** The resolver's withdraw
  handler approves exactly the resolution transactions of §7, and a court
  instance's withdraw handler approves any transaction that mints one token
  under its policy, which its mint handler allows only when it wins a poll. A
  contract that uses either credential as its own authorizer (for example as
  a market resolver or an order owner) inherits exactly those approvals.
