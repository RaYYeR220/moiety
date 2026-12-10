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
- **Disputed.** Anyone may **dispute** a pending assertion. The dispute locks
  the same bond and, in the same transaction, opens the court: a
  contracts-library DAO poll whose three options are the three court ruling
  scripts. When the poll is ended with a winning ruling script, that script
  mints a permanent **receipt** named after the poll. Anyone can then
  **rule**: the market is resolved to the receipt's ruling. The side the
  ruling agrees with takes back its own bond plus half of the other side's;
  the other half goes to the market's treasury.

An assertion that will not finalize or be ruled on is **withdrawn**: its
bonds are graded against the market's recorded outcome, or, for a market
never resolved by its deadline, distributed by the rules of §5.6.

Opening a DAO poll needs a DAO stake position. So that any watcher can
dispute without one, the protocol owns **court seats**: DAO stake positions
whose owner is `Script(resolver_hash)`. The resolver's withdraw-0 lets a seat
do exactly two things: open the poll of the one dispute in the same
transaction, or, once it holds many locks, take a deposit (§9). Seats are
created from plain ada UTxOs sent to the resolver's address (`OpenSeat`).

Every parameter of a resolution (bond, liveness, court window, treasury) comes
from the market's datum, where it was copied from Settings at creation. The
resolver and the court read no Settings.

The `resolver` validator has four handlers:

- **mint**: assertion NFTs (`Assert`, `Retire`);
- **spend**: assertion UTxOs (`Dispute`, `Finalize`, `Rule`, `Withdraw`) and
  plain UTxOs at its address (`OpenSeat`);
- **withdraw**: the authorization that market resolutions and court seats
  rely on (§7);
- **publish**: registration of the resolver's stake credential.

The `court` validator is instantiated three times, once per ruling (§8).

## 2. Parameters

`resolver`:

| Parameter | Type | Meaning |
|---|---|---|
| `market_policy` | `PolicyId` | Policy id of the market NFTs. |
| `proposal_policy` | `PolicyId` | Hash of the DAO proposal validator, also its proposal NFT policy. |
| `stake_policy` | `PolicyId` | Hash of the DAO stake validator, also its stake position NFT policy; court seats live there. |
| `court` | `CourtEffects` | `{ yes_wins, no_wins, invalid }`: hashes of the three `court` instances. |

`court`:

| Parameter | Type | Meaning |
|---|---|---|
| `proposal_policy` | `PolicyId` | Hash of the DAO proposal validator, pinned so that no other proposal validator can make a ruling script win. |
| `_ruling` | `Ruling` (= `Outcome`) | Not read by the code. It makes `YesWins`, `NoWins` and `Invalid` three distinct scripts. |

Constant: `seat_prune_threshold = 16` (`resolver.ak`), the number of locks
from which a seat accepts a deposit.

`resolver_hash` is the assertion NFT policy, the payment credential of every
assertion UTxO, the owner of every court seat, and the stake credential of the
withdraw-0 authorization. A court instance's hash is its receipt policy, the
payment credential of its receipts, and its stake credential (the DAO effect
withdrawal).

## 3. Tokens

**Assertion NFT** `(resolver_hash, id)`, where `id = derive_id(seed)` (28
bytes) for the seed UTxO spent when the assertion is made.

- **Supply.** `Assert` mints exactly `+1` of `derive_id(seed)` with `seed`
  spent in the same transaction, alone under `resolver_hash`. `Retire` accepts
  only burns: every quantity under `resolver_hash` in the mint is negative. An
  id can therefore never be minted twice (I1).
- **Custody.** The NFT is minted into the assertion UTxO at the canonical
  resolver address, alongside nothing but ada. `Dispute` recreates the UTxO
  at the same address with the same non-ada value. `Finalize`, `Rule` and
  `Withdraw` require the NFT to be burned. The NFT never leaves its assertion
  UTxO (I1).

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
| `Disputed` (1) | `disputer: Address`, `disputed_at: Int` (ms), `court: AssetName` | Disputed by `disputer` (a well-formed address). `disputed_at` is the upper bound of the disputing transaction, which is also the poll's start time. `court` is the asset name of the DAO poll's NFT opened by the dispute. |

Only `status` ever changes; the other six fields are fixed at `Assert` (I2).

### 4.2 Receipt UTxO

An output at the canonical address of a court instance `r`, holding one
`(r, poll)` token. Its datum and its other contents are not checked. It can
never be spent.

### 4.3 Court seat

A contracts-library DAO stake position: a UTxO whose payment credential is
`Script(stake_policy)`, holding its stake NFT and staked governance tokens,
with an inline `StakePositionDatum { owner, delegatee, locks }` whose `owner`
is `Script(resolver_hash)`. The DAO's stake validator governs it (the
library's `docs/dao/spec.md` §4.b and §5); every action it puts behind the
owner's authorization runs the resolver's withdraw-0, which allows only those
listed in §7.

### 4.4 Redeemers

| Purpose | Type | Redeemer | Fields |
|---|---|---|---|
| resolver mint | `ResolverMint` | `Assert` (0) | `seed: OutputReference`, `output_index: Int` (index of the new assertion UTxO) |
| resolver mint | `ResolverMint` | `Retire` (1) | none |
| resolver spend | `AssertionSpend` | `Dispute` (0) | `proposal: AssetName` (the NFT name of the poll the dispute opens), `output_index: Int` (index of the continuation) |
| resolver spend | `AssertionSpend` | `Finalize` (1) | none |
| resolver spend | `AssertionSpend` | `Rule` (2) | none |
| resolver spend | `AssertionSpend` | `Withdraw` (3) | none |
| resolver spend | `AssertionSpend` | `OpenSeat` (4) | none: spend a plain ada UTxO to create a court seat named after it |
| resolver withdraw, resolver publish | any `Data` | ignored | |
| court mint, withdraw, spend, publish | any `Data` | ignored | |

The spend handler dispatches on the redeemer: `OpenSeat` goes to
`validate_open_seat` and does not read the datum; every other redeemer needs a
datum decoding as `AssertionDatum` and goes to `validate_assertion`, which
refuses `OpenSeat`.

### 4.5 State machine

```mermaid
stateDiagram-v2
    [*] --> Pending: Assert (market bond locked)
    Pending --> Disputed: Dispute (bond matched, court poll opened in the same transaction)
    Pending --> [*]: Finalize (starts after liveness_end, market resolved to the claim)
    Disputed --> [*]: Rule (court receipt referenced, market resolved to the ruling)
    Pending --> [*]: Withdraw
    Disputed --> [*]: Withdraw
```

`Withdraw` applies in any state once the market has an outcome, or, for a
market without one, in a transaction that starts after its `resolve_deadline`
(§5.6). Every terminal transition burns the assertion NFT and pays out the
UTxO's lovelace (§6).

### 4.6 Definitions

For an assertion input spent in a transaction:

- `id` is the name of the input's only token under `resolver_hash`. The spend
  fails unless the input holds exactly one token under `resolver_hash`, with
  quantity 1.
- `held` is the input's lovelace.
- `tag` is the input's own output reference. Bond payouts are tagged
  payments (README §5.2) with this tag; payments to the treasury use
  `ForfeitOf { assertion: id }`.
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
- `slashed = floor(bond / 2)`.
- **decided(o, treasury)**, the payout of a dispute decided in favour of the
  truth `o`: a tagged payment to `winner(o)` with `tag` of at least
  `held − slashed` lovelace, and a tagged payment to `treasury` with
  `ForfeitOf { assertion: id }` of at least `slashed` lovelace.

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

### 5.2 Dispute: match the bond and open the court

The dispute and its court are created together: the poll that will judge the
dispute is minted in the disputing transaction, under the DAO's own
proposal-creation rules.

**Scripts executed:** `resolver` spend handler,
`Dispute { proposal, output_index }`; the DAO proposal validator, mint
(`MintProposal`); the DAO stake validator, spend (`CreateProposal`), for the
stake position that creates the poll. If that position is a court seat, its
owner's authorization is the `resolver` withdraw handler (§7); otherwise it is
whatever that position's owner requires.

| | |
|---|---|
| **Inputs** | The assertion, with `status = Pending`; it is the only input in the transaction whose payment credential is `Script(resolver_hash)`. The DAO stake position creating the poll (a court seat, or anyone's own position). |
| **Reference inputs** | The market UTxO of `datum.market`. Whatever the DAO's proposal creation reads (its settings). |
| **Mint** | `+1` of `(proposal_policy, proposal)`: the poll's NFT. The DAO names it after the output reference of the stake position that creates it. |
| **Outputs** | The continuation at `output_index` (§4.6): datum equal to the spent datum except `status = Disputed { disputer, disputed_at, court: proposal }`; lovelace at least `held + bond`. The **poll**: the first output whose payment credential is `Script(proposal_policy)` and which holds exactly one `(proposal_policy, proposal)` token, with an inline datum decoding as the DAO's `ProposalDatum`. |
| **Withdrawals** | `Script(resolver_hash)`, when a court seat creates the poll. |
| **Signatories** | None required by the resolver. Anyone may dispute. |
| **Validity range** | Ends by `liveness_end`; `disputed_at = upper`. |
| **Constraints** | `terms.outcome = None`; `disputer` is a well-formed address. The poll's `status` is `Draft { .. }`; its `results` are exactly `[court.yes_wins, court.no_wins, court.invalid]`; its `start_time = disputed_at`; and `start_time + draft_length + voting_length + tally_length + terms.liveness <= terms.resolve_deadline`, with the phase lengths taken from the poll's `timing_config`. |

The DAO sets a new poll's `start_time` to the upper bound of the transaction
that creates it, so the poll starts with the dispute. Since the poll is minted
in the disputing transaction, which spends only one assertion, a poll judges
exactly one dispute, and an assertion is disputed at most once.

### 5.3 Finalize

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

### 5.4 Close the poll: the court receipt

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

### 5.5 Rule

The court's receipt resolves the market. The poll may have been closed by any
earlier transaction.

**Scripts executed:** `resolver` spend handler (`Rule`) for the assertion;
`resolver` mint handler (`Retire`); `market` spend handler
(`Resolve { outcome: ruling, output_index }`); `resolver` withdraw handler
(§7).

| | |
|---|---|
| **Inputs** | The assertion, `status = Disputed { disputer, court: poll, .. }`; the market UTxO of `datum.market`. |
| **Reference inputs** | The receipt of `poll` (§4.6, `receipt_ruling`). |
| **Mint** | `−1` of `(resolver_hash, id)`; only burns under `resolver_hash`. |
| **Outputs** | **decided(ruling, treasury)** (§4.6), where `treasury` is read from the datum of the market input being resolved; the market continuation. |
| **Withdrawals** | `Script(resolver_hash)`, required by the market. |
| **Signatories** | None required. Anyone may rule. |
| **Validity range** | Starts from `close_time` and ends by `resolve_deadline` (market). |
| **Constraints** | `receipt_ruling(poll) = Some(ruling)`; `retired`; `resolved_to(datum.market) = Some(ruling)`. |

### 5.6 Withdraw

Concludes an assertion that will not finalize or be ruled on.

**Scripts executed:** `resolver` spend handler (`Withdraw`); `resolver` mint
handler (`Retire`).

| | |
|---|---|
| **Inputs** | The assertion, in any status. |
| **Reference inputs** | The market UTxO of `datum.market`; for a disputed assertion of an unresolved market, optionally the poll's receipt. |
| **Mint** | `−1` of `(resolver_hash, id)`; only burns under `resolver_hash`. |
| **Outputs** | Per the table below. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may withdraw. |
| **Validity range** | If `terms.outcome = None`: starts after `resolve_deadline`, and in the split rows of the table also after `claim_deadline`. Otherwise any. |
| **Constraints** | `retired`, and the table below. |

| `terms.outcome` | Assertion `status` | Condition | Required payments |
|---|---|---|---|
| `Some(o)` | `Pending` | `o = datum.outcome` | `proposer`: at least `held`, tag `tag` |
| `Some(o)` | `Pending` | `o ≠ datum.outcome` | the market's `treasury`: at least `held`, tag `ForfeitOf { assertion: id }` |
| `Some(o)` | `Disputed { .. }` | | **decided(o, terms.treasury)** |
| `None`, range starts after `resolve_deadline` | `Pending` | | `proposer`: at least `held`, tag `tag` |
| `None`, range starts after `resolve_deadline` | `Disputed { court: poll, .. }` | `receipt_ruling(poll) = Some(r)` | **decided(r, terms.treasury)** |
| `None`, range starts after `claim_deadline` | `Disputed { court: poll, .. }` | `receipt_ruling(poll) = None`, `disputer = proposer` | that address: at least `held`, tag `tag` |
| `None`, range starts after `claim_deadline` | `Disputed { court: poll, .. }` | `receipt_ruling(poll) = None`, `disputer ≠ proposer` | `disputer`: at least `bond`; `proposer`: at least `held − bond`; both tag `tag` |
| `None`, range does not start after `resolve_deadline` | any | | refused |
| `None`, range does not start after `claim_deadline` | `Disputed { court: poll, .. }` | `receipt_ruling(poll) = None` | refused |

`receipt_ruling` looks only at the reference inputs of the withdrawing
transaction. Receipts are permanent, so between `resolve_deadline` and
`claim_deadline` a disputed assertion of an unresolved market can only be
withdrawn by showing its court's receipt.

### 5.7 Deposit into a court seat

**Scripts executed:** the DAO stake validator, spend (`Deposit`); the
`resolver` withdraw handler (§7), as the seat owner's authorization.

| | |
|---|---|
| **Inputs** | The court seat, whose datum holds at least `seat_prune_threshold` (16) locks, expired or not. |
| **Outputs** | The seat's continuation, as the DAO's `Deposit` requires: staked tokens not decreasing, expired locks pruned. |
| **Withdrawals** | `Script(resolver_hash)`. |
| **Signatories** | None required. Anyone may deposit, including nothing (which only prunes expired locks). |
| **Validity range** | As the DAO's `Deposit` requires (a finite lower bound). |

A seat with fewer locks refuses every deposit.

### 5.8 Open a court seat

A plain ada UTxO at the resolver's address is turned into a court seat named
after it. The DAO's `CreatePosition` names a new position's NFT
`token_name_from_ref(owner_utxo)` and sets its `owner` to the payment
credential of `owner_utxo`, here `Script(resolver_hash)`.

**Scripts executed:** `resolver` spend handler (`OpenSeat`) for the plain
UTxO; the DAO stake validator, mint (`CreatePosition { owner_utxo, out_idx }`).

| | |
|---|---|
| **Inputs** | A UTxO whose payment credential is `Script(resolver_hash)` and whose value is only lovelace; its datum is not read. Any others (the governance tokens to stake). |
| **Mint** | `+1` of `(stake_policy, token_name_from_ref(<that UTxO's output reference>))`. The DAO's mint rules check the rest. |
| **Outputs** | The new seat, as the DAO's `CreatePosition` requires: at a `Script(stake_policy)` address, holding its NFT, at least one staked token and lovelace, with `StakePositionDatum { owner: Script(resolver_hash), delegatee: None, locks: [] }`. The plain UTxO's lovelace is not constrained. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may open a seat. |
| **Validity range** | Any. |
| **Constraints** | None beyond the above. |

An assertion UTxO is never spent with `OpenSeat`: it holds an NFT, so
`validate_open_seat` refuses it, and `validate_assertion` refuses `OpenSeat`
outright.

### 5.9 Register the stake credentials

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

Every terminal action burns the assertion NFT and pays out the assertion
UTxO's whole lovelace (`held`) as tagged payments:

| Action | Payments |
|---|---|
| `Finalize` | `proposer`: `held` |
| `Rule` | `winner(ruling)`: `held − slashed`; the market's treasury: `slashed` |
| `Withdraw`, market resolved to `o`, `Pending` | `proposer`: `held` if the claim is right; otherwise the market's treasury: `held` |
| `Withdraw`, market resolved to `o`, `Disputed` | `winner(o)`: `held − slashed`; the market's treasury: `slashed` |
| `Withdraw`, unresolved past `resolve_deadline`, `Pending` | `proposer`: `held` |
| `Withdraw`, unresolved past `resolve_deadline`, receipt shown | `winner(ruling)`: `held − slashed`; the market's treasury: `slashed` |
| `Withdraw`, unresolved past `claim_deadline`, no receipt shown | each party its own: `disputer` `bond`, `proposer` the rest (one payment if they are the same address) |

`held` is the proposer's bond plus the asserting transaction's extra ada and,
once disputed, the disputer's bond and any extra ada added by `Dispute`. A
decided dispute therefore gives the winning side its own bond back plus half
of the loser's (and any extra ada), and costs the losing side its whole bond.
A self-dispute, in which proposer and disputer are the same party, loses half
a bond to the treasury whenever the dispute is decided.

## 7. Authorization (withdraw-0)

The resolver's withdraw handler (`validate_authorization`) is what two kinds
of action rely on: a market whose `resolver` is `Script(resolver_hash)` asks
for it to `Resolve` ([`market.md`](market.md) §5.2), and the DAO stake
validator asks for it whenever a court seat's owner must authorize. One
withdrawal satisfies every such check in the transaction, so the handler
inspects all of them:

- **relying** is the list of market ids of the transaction inputs whose
  payment credential is `Script(market_policy)` and whose inline datum (which
  must decode as `MarketDatum`) names `Script(resolver_hash)` as resolver.
  Each such input must hold exactly one token under `market_policy`, with
  quantity 1; its name is the market id.
- **seats** is the list of transaction inputs whose payment credential is
  `Script(stake_policy)` and whose inline datum (which must decode as
  `StakePositionDatum`) has `owner = Script(resolver_hash)`, each with its
  spend redeemer, which must decode as the DAO's `StakeRedeemer`, and its
  number of locks.
- **assertion actions** is the list of transaction inputs whose payment
  credential is `Script(resolver_hash)`, each with its market (from its inline
  `AssertionDatum`) and its spend redeemer (an `AssertionSpend`); every such
  input must have both.

The handler approves when all of the following hold:

- **relying** or **seats** is not empty;
- every market in **relying** has an assertion action for the same market
  spent with `Finalize` or `Rule`;
- every seat is spent with `Deposit` while holding at least
  `seat_prune_threshold` (16) locks, or with `CreateProposal` when the
  assertion actions are exactly one `Dispute { proposal, .. }` and `proposal`
  equals `token_name_from_ref(<the seat's output reference>)`, the name the
  DAO gives the poll that seat creates. Every other seat action
  (`CosignProposal`, `VoteProposal`, `Withdraw`, `ClosePosition`,
  `DelegateTo`) is refused.

The handler does not check outcomes: each concluding assertion's own spend
handler requires its market to be resolved to the assertion's claim
(`Finalize`) or to the court's ruling (`Rule`). The per-market and per-seat
rules are what stop one withdrawal from authorizing anything else in the
transaction. Because every input at the resolver's address must carry an
`AssertionDatum` for the handler, a plain UTxO spent with `OpenSeat` cannot
share a transaction with any action that needs the withdraw-0.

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
- **publish**: accepts only `RegisterCredential` (§5.9).

The DAO's `EndProposal` requires the declared winner's withdrawal, and the
winner's withdraw handler requires the receipt mint, so every poll ended with
a ruling script as winner leaves that script's receipt, named after the poll,
at that script's address. A poll that serves as a court has
`results = [court.yes_wins, court.no_wins, court.invalid]` (checked by
`Dispute`), so option 0 stands for `YesWins`, option 1 for `NoWins` and
option 2 for `Invalid`.

## 9. The court seat

A dispute must open its court in the same transaction, and opening a DAO poll
takes a stake position holding at least the DAO's `create` threshold, with its
owner's authorization. A disputer with such a position can use it. Any other
watcher uses a court seat, a position owned by `Script(resolver_hash)`, whose
owner's authorization is the resolver's withdraw-0 (§7):

| Seat action (DAO `StakeRedeemer`) | Allowed |
|---|---|
| `CreateProposal` | Only to open the poll of the single `Dispute` in the transaction: the dispute's `proposal` must be the poll this seat creates. |
| `Deposit` | Only while the seat holds at least `seat_prune_threshold` (16) locks; then anyone may add governance tokens and prune expired locks. |
| `CosignProposal`, `VoteProposal` | Never: the seat takes no side in any poll. |
| `Withdraw`, `ClosePosition` | Never: staked tokens never leave the seat. |
| `DelegateTo` | Never: the seat's `delegatee` stays `None`, so no one can cosign or vote for it. |

Anyone creates a seat by sending a plain ada UTxO to the resolver's address
and spending it with `OpenSeat` into a new DAO stake position named after it
(§5.8); the seat's stake is whatever its creator deposits then. Any number of
seats may exist. A poll opened by a seat starts in `Draft` with the seat's
stake as its cosigning stake, as for any DAO proposal. Each poll the seat
opens adds a lock to the seat's datum until that poll's draft deadline; locks
accumulate until there are `seat_prune_threshold` of them, from which point a
`Deposit` may prune the expired ones. Keeping a seat's UTxO unchanged between
disputes is the point of the threshold: a seat with few locks can only be
spent by a dispute. The DAO's `create` threshold and phase lengths come from
the DAO's settings.

## 10. Timing

| Step | Window |
|---|---|
| `Assert` | starts from `close_time`; `asserted_at = upper`; `liveness_end = upper + liveness`; `liveness_end + court_window <= resolve_deadline` |
| `Dispute` | ends by `liveness_end`; `disputed_at = upper = ` the poll's `start_time`; `start_time + draft_length + voting_length + tally_length + liveness <= resolve_deadline`; market unresolved |
| Close the poll (DAO) | starts from `start_time + draft_length + voting_length + tally_length` |
| `Finalize` | starts after `liveness_end`; ends by `resolve_deadline` (market) |
| `Rule` | ends by `resolve_deadline` (market), once the receipt exists |
| `Withdraw`, market unresolved, receipt shown or `Pending` | starts after `resolve_deadline` |
| `Withdraw`, market unresolved, disputed, no receipt shown | starts after `claim_deadline` |
| `Withdraw`, market resolved | any time |

A dispute is accepted only if its poll can close with a liveness window still
left to apply the ruling before `resolve_deadline`. The assertion reserved
`court_window` after its liveness window, so a dispute filed at the end of
that window passes the timing check only if the DAO's
`draft_length + voting_length + tally_length` plus the market's `liveness`
fits within `court_window`. Settings documents `court_window` that way; it is
a governance assumption checked at deployment, not on-chain (§13). A receipt
that appears after `resolve_deadline` no longer resolves the market, which
settles as `Invalid`, but it still decides the bonds through `Withdraw`.

## 11. Invariants

| # | Invariant | Tests |
|---|---|---|
| I1 | **Assertion NFT uniqueness and custody.** An assertion NFT is minted once, from a spent seed, into a UTxO at the canonical resolver address holding only ada and the NFT; it never leaves that UTxO, and every terminal action burns it. `Retire` only burns. | `assert_an_outcome_with_the_market_bond`, `assert_fails_at_a_franken_address`, `assert_fails_with_dust_in_the_assertion`, `retire_only_burns`, `retire_cannot_mint`, `finalize_fails_keeping_the_nft`, `withdraw_fails_without_burning_the_nft` |
| I2 | **Claim integrity.** `bond` equals the market's bond, `asserted_at` the asserting transaction's upper bound, and `liveness_end` that bound plus the market's liveness. `market`, `outcome`, `proposer`, `bond`, `asserted_at` and `liveness_end` never change; `Dispute` changes only `status`. | `audit_m05_assert_fails_with_a_bond_above_the_market_bond`, `assert_fails_below_the_market_bond`, `assert_fails_backdated`, `assert_fails_postdated`, `assert_fails_with_a_short_liveness`, `dispute_fails_rewriting_the_claim` |
| I3 | **Admission.** An assertion is made only for an unresolved market that names the resolver, by a transaction starting from `close_time`, as `Pending`, with the bond locked in the UTxO, a well-formed proposer, and `liveness_end + court_window <= resolve_deadline`. Settings is not read. | `assert_needs_no_settings`, `assert_fails_without_locking_the_bond`, `audit_m07_assert_fails_without_room_for_a_court`, `assert_with_exactly_enough_room_for_a_court`, `assert_fails_for_a_market_resolved_by_a_key`, `assert_fails_for_a_resolved_market`, `assert_fails_before_close`, `assert_fails_already_disputed`, `audit_m08_assert_fails_with_an_unpayable_proposer` |
| I4 | **Dispute.** Only a `Pending` assertion of an unresolved market is disputed, by a transaction ending by `liveness_end`, adding at least `bond` lovelace, stamped `disputed_at = upper`, by a well-formed disputer. | `dispute_matches_the_bond_and_opens_the_court`, `audit_m01_dispute_fails_stamped_in_the_future`, `dispute_fails_backdated`, `dispute_fails_after_liveness`, `dispute_fails_without_a_matching_bond`, `dispute_fails_after_the_market_is_resolved`, `audit_m08_dispute_fails_with_an_unpayable_disputer`, `a_disputed_assertion_cannot_be_disputed_again` |
| I5 | **The court is opened by the dispute.** The dispute's `court` is a poll minted in the disputing transaction, which spends no other assertion; the poll is in `Draft`, has options exactly the three ruling scripts in the order `YesWins`, `NoWins`, `Invalid`, starts at `disputed_at`, and its draft, voting and tally phases plus the market's liveness end by `resolve_deadline`. | `dispute_matches_the_bond_and_opens_the_court`, `audit_m02_dispute_fails_with_an_existing_poll`, `audit_m02_dispute_fails_for_two_assertions_at_once`, `dispute_fails_naming_another_poll_as_its_court`, `dispute_fails_with_options_in_another_order`, `dispute_fails_with_a_poll_already_voting`, `audit_r02_dispute_fails_with_a_poll_starting_later`, `audit_r02_dispute_fails_when_the_court_cannot_rule_in_time`, `a_court_that_just_fits_is_accepted` |
| I6 | **Court receipts.** A receipt `(r, poll)` is minted only by the winning ruling script `r` of the single poll closing in the transaction, exactly one, named after that poll, into `r`'s canonical address, where it stays forever; the winning script's withdrawal cannot run without minting it. | `the_winning_ruling_leaves_a_receipt_named_after_the_poll`, `a_losing_ruling_cannot_leave_a_receipt`, `the_receipt_must_be_named_after_the_poll`, `the_receipt_must_stay_at_the_court`, `no_receipt_without_a_closing_poll`, `one_receipt_per_transaction`, `no_receipt_when_two_polls_close_together`, `the_effect_refuses_to_run_without_minting_its_receipt` (the court's refusal to spend: no test) |
| I7 | **Finalize.** Only a `Pending` assertion finalizes, strictly after `liveness_end`, in a transaction that resolves its market to its claim; the proposer receives `held`. | `finalize_after_liveness_returns_the_bond`, `finalize_fails_at_the_end_of_liveness`, `finalize_fails_resolving_the_market_differently`, `finalize_fails_without_resolving_the_market`, `finalize_fails_paying_someone_else`, `finalize_fails_for_a_disputed_assertion` |
| I8 | **Rule.** Only a disputed assertion is ruled on, on the evidence of its court's receipt at a ruling script's address; the market is resolved to the ruling, and the bonds are paid as **decided** (§4.6). Ending the poll in another transaction does not prevent it. | `the_court_upholds_the_claim_and_pays_the_proposer`, `the_court_overturns_the_claim_and_pays_the_disputer`, `an_invalid_ruling_pays_the_disputer`, `audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere`, `rule_fails_paying_the_losing_party`, `rule_fails_resolving_against_the_ruling`, `rule_fails_without_a_receipt`, `rule_fails_with_the_receipt_of_another_poll`, `rule_fails_with_a_receipt_away_from_its_court`, `rule_fails_for_a_pending_assertion` |
| I9 | **Withdraw.** A withdrawal follows the table of §5.6: graded on the recorded outcome when the market is resolved; after an unresolved deadline, the proposer takes back an undisputed claim's bond and a shown receipt decides a dispute; without a receipt, a dispute is split, each side taking its own bond, only after `claim_deadline`. It is refused for an unresolved market before `resolve_deadline`. | `a_right_but_late_claim_gets_its_bond_back`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury`, `a_wrong_claim_cannot_reclaim_its_bond`, `a_dispute_settled_elsewhere_pays_whoever_was_right`, `an_unfinalized_claim_gets_its_bond_back_after_the_deadline`, `a_ruling_nobody_applied_still_decides_the_bonds`, `audit_r01_the_loser_cannot_split_by_omitting_the_receipt`, `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline`, `a_self_dispute_returns_the_whole_pot_after_the_claim_deadline`, `withdraw_fails_before_the_deadline_while_unsettled` |
| I10 | **A decided dispute costs the loser half a bond.** Whenever a dispute is decided (by `Rule`, by the market's recorded outcome, or by a receipt after the deadline), the winning side receives at least `held − floor(bond / 2)` under the assertion's tag and the market's treasury at least `floor(bond / 2)` under `ForfeitOf { assertion: id }`. Every other terminal action pays `held` in full to the parties of §6. Two parties at the same address are paid through one check. | `rule_fails_without_the_treasury_half`, `rule_fails_paying_the_winner_the_whole_pot`, `a_self_dispute_costs_half_a_bond`, `finalize_fails_paying_someone_else`, `rule_fails_paying_the_losing_party`, `a_wrong_claim_cannot_reclaim_its_bond`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury`, `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline` (two assertions in one transaction: no test) |
| I11 | **Market authorization.** The resolver's withdrawal approves a transaction only if something in it relies on the resolver, and every relying market has an assertion of its own concluding with `Finalize` or `Rule` in the same transaction. | `authorizes_a_market_backed_by_a_finalizing_assertion`, `refuses_a_market_without_an_assertion`, `refuses_when_the_assertion_is_only_being_disputed`, `refuses_a_second_market_riding_on_one_assertion`, `refuses_when_nothing_relies_on_it`, `refuses_a_transaction_with_only_key_resolved_markets` |
| I12 | **Seat authorization.** A court seat is only ever used to open the poll of the single dispute in the same transaction, or, while it holds at least 16 locks, topped up and pruned (`Deposit`); it never cosigns, votes, withdraws its stake, closes or delegates. | `the_seat_opens_the_court_of_the_dispute_in_its_transaction`, `the_seat_refuses_to_open_a_poll_the_dispute_does_not_bind`, `the_seat_refuses_to_open_a_poll_without_a_dispute`, `the_seat_refuses_two_assertions_in_one_transaction`, `anyone_may_prune_a_seat_with_many_locks`, `nobody_can_churn_a_seat_with_few_locks`, `the_seat_never_cosigns`, `the_seat_never_votes`, `the_seat_never_closes`, `the_seat_never_withdraws_its_stake`, `the_seat_is_never_delegated` |
| I13 | **Opening a seat.** A UTxO at the resolver's address holding only lovelace can be spent only in a transaction that mints the DAO stake NFT named after it, so it becomes a seat owned by the resolver; an assertion is never spent this way. | `a_plain_utxo_opens_a_seat_named_after_it`, `a_plain_utxo_cannot_be_taken_without_opening_its_seat`, `a_utxo_holding_tokens_cannot_open_a_seat`, `an_assertion_is_never_spent_to_open_a_seat` |
| I14 | **Stake credentials.** The resolver's and the court instances' stake credentials can be registered, never unregistered or delegated. | `the_stake_credential_can_be_registered`, `the_stake_credential_can_never_be_deregistered` |
| I15 | **No Settings.** No resolver or court handler reads Settings: bond, liveness, court window and treasury come from the market. | `assert_needs_no_settings`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury` |
| I16 | **Composability.** Each handler asserts only about its own input and continuation, its own mint, the market input or reference input of the assertion's market, the poll it creates or the receipt it references, the tagged payments and the validity range; `Dispute` additionally requires that no other assertion is spent alongside, and `OpenSeat` that the seat's NFT is minted. The withdraw handler asserts only about the market, seat and assertion inputs of the transaction. None asserts the number of other inputs or outputs, or unrelated value. | by construction |

## 12. Threat model

Attacker goals as in [`market.md`](market.md) §7: steal, block others, halt,
block use, slow down. Labels R-01 to R-05 refer to the findings of the
protocol's audit; R-06 is in [`book.md`](book.md), R-07 in
[`market.md`](market.md).

| Attack | Goal | Mitigation | Tests |
|---|---|---|---|
| Resolve a market that relies on the resolver without any assertion, or with one that is only being disputed. | steal | The withdraw handler requires a `Finalize` or `Rule` of an assertion of the same market (I11). | `refuses_a_market_without_an_assertion`, `refuses_when_the_assertion_is_only_being_disputed` |
| "One withdraw-0 satisfies every check": a second market rides along on one assertion's finalization, or a seat action rides along on a resolution. | steal | Every relying market needs its own concluding assertion, and every seat action is checked on its own (I11, I12). | `refuses_a_second_market_riding_on_one_assertion`, `the_seat_refuses_to_open_a_poll_without_a_dispute` |
| Use the resolver's withdrawal in a transaction where nothing relies on it, to satisfy some other check that names the resolver. | steal | The handler refuses when there is neither a relying market nor a seat (I11). | `refuses_when_nothing_relies_on_it`, `refuses_a_transaction_with_only_key_resolved_markets` |
| R-01. The loser of a ruling nobody applied omits the receipt to split the bonds. | steal | Without a receipt shown, a dispute can only be split after `claim_deadline`; until then the ruling's receipt, which is permanent, decides (I9). | `audit_r01_the_loser_cannot_split_by_omitting_the_receipt`, `a_ruling_nobody_applied_still_decides_the_bonds`, `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline` |
| R-02. The party opening the court chooses its poll: one that starts later than the dispute, or whose phases end too late to apply the ruling before `resolve_deadline`, so that the dispute ends in `Invalid` with the bonds returned. | halt | The poll is minted in the disputing transaction, starts at `disputed_at`, and its phases plus the market's liveness must end by `resolve_deadline` (I5). | `audit_r02_dispute_fails_with_a_poll_starting_later`, `audit_r02_dispute_fails_when_the_court_cannot_rule_in_time`, `a_court_that_just_fits_is_accepted` |
| R-03. A dead poll: the court's draft is rejected, or the poll ends tied or below the `execute` threshold, so no ruling exists. | halt | Documented limit (§13): the dispute is split after `claim_deadline`, each side taking its own bond, and the market settles as `Invalid` unless another assertion finalizes. | `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline` |
| R-04. Escalation needs DAO stake: a watcher without a stake position cannot open a court, so cannot dispute. | block others | Court seats open the poll for any disputer (I12); anyone can open a seat from a plain UTxO (I13). | `the_seat_opens_the_court_of_the_dispute_in_its_transaction`, `a_plain_utxo_opens_a_seat_named_after_it` |
| R-05. The DAO's settings reach live markets: its authority changes the `create` threshold, the phase lengths or the `execute` threshold while disputes are possible, for example making every new poll too long for the timing check so that no dispute can be filed. | halt, steal | Privileged and documented (§13). Settings documents `court_window` to cover the DAO's phases plus `liveness`; nothing on-chain enforces it. | `audit_r02_dispute_fails_when_the_court_cannot_rule_in_time` |
| Self-dispute: dispute one's own false claim (from the same or a second address) so that nobody else can, and recover both bonds whatever the ruling. | steal, block others | A decided dispute costs the losing side half a bond, paid to the market's treasury (I10). | `a_self_dispute_costs_half_a_bond`, `rule_fails_without_the_treasury_half`, `rule_fails_paying_the_winner_the_whole_pot` |
| Use the seat's stake to sponsor an unrelated poll, vote, cosign, take its stake out, close it, or delegate it. | steal, block use | The seat may only open the poll of the single dispute in the transaction, or take a deposit (I12). | `the_seat_refuses_to_open_a_poll_the_dispute_does_not_bind`, `the_seat_refuses_to_open_a_poll_without_a_dispute`, `the_seat_refuses_two_assertions_in_one_transaction`, `the_seat_never_votes`, `the_seat_never_cosigns`, `the_seat_never_withdraws_its_stake`, `the_seat_never_closes`, `the_seat_is_never_delegated` |
| Churn a seat: spend it block after block (for example with empty deposits) so that disputes built on its current UTxO keep failing. | block others, slow down | A seat accepts a deposit only once it holds at least 16 locks (I12). | `nobody_can_churn_a_seat_with_few_locks`, `anyone_may_prune_a_seat_with_many_locks` |
| Take a plain UTxO sent to the resolver's address, or spend an assertion as if it were one. | steal | A plain UTxO can only be spent into a seat named after it; a UTxO holding tokens, including an assertion, cannot be spent with `OpenSeat` (I13). | `a_plain_utxo_cannot_be_taken_without_opening_its_seat`, `a_utxo_holding_tokens_cannot_open_a_seat`, `an_assertion_is_never_spent_to_open_a_seat` |
| Finalize while resolving the market to another outcome, without resolving it, or for a disputed assertion. | steal | `Finalize` requires `Pending` and `resolved_to(market) = Some(claim)` (I7). | `finalize_fails_resolving_the_market_differently`, `finalize_fails_without_resolving_the_market`, `finalize_fails_for_a_disputed_assertion` |
| Whale bond: assert with a bond no honest disputer can match. | block others | The bond equals the market's bond exactly (I2). | `audit_m05_assert_fails_with_a_bond_above_the_market_bond` |
| Wrong end of the validity window: backdate or postdate an assertion or a dispute; stamp a dispute far in the future; finalize at the very end of liveness; dispute after liveness; assert before close. | steal, block others | `asserted_at` and `disputed_at` equal the transaction's upper bound; `Dispute` ends by `liveness_end`; `Finalize` starts after it; `Assert` starts from `close_time` (I2–I4, I7). | `assert_fails_backdated`, `assert_fails_postdated`, `dispute_fails_backdated`, `audit_m01_dispute_fails_stamped_in_the_future`, `finalize_fails_at_the_end_of_liveness`, `dispute_fails_after_liveness`, `assert_fails_before_close` |
| An assertion that leaves no room for a court, so that any dispute ends in `Invalid`. | halt | `liveness_end + court_window <= resolve_deadline` (I3). | `audit_m07_assert_fails_without_room_for_a_court`, `assert_with_exactly_enough_room_for_a_court` |
| Unpayable addresses: name a proposer or disputer that no output can be built to, locking the other side's winnings. | steal, block use | Both must be well-formed addresses (I3, I4). | `audit_m08_assert_fails_with_an_unpayable_proposer`, `audit_m08_dispute_fails_with_an_unpayable_disputer` |
| Resolution/refund race: withdraw bonds as "never settled" while the market can still be resolved. | steal | An unresolved market's assertions are withdrawn only by a transaction starting after `resolve_deadline`; resolution ends by it (I9, [`market.md`](market.md) I11). | `withdraw_fails_before_the_deadline_while_unsettled`, `resolve_fails_after_the_deadline` |
| Late dispute: after the market is resolved, dispute a wrong pending claim to take its bond instead of the treasury. | steal | `Dispute` requires the market unresolved (I4). | `dispute_fails_after_the_market_is_resolved` |
| Cheap disputes. | steal | A dispute adds at least `bond` (I4). | `dispute_fails_without_a_matching_bond` |
| Datum hijacking: change the claim, the proposer or the bond while disputing. | steal | The continuation equals the spent datum except `status` (I2). | `dispute_fails_rewriting_the_claim` |
| Dispute twice, replacing the disputer or the court. | steal | `Dispute` requires `Pending` (I4). | `a_disputed_assertion_cannot_be_disputed_again` |
| Use a pre-existing poll (staged in advance, or opened for another market), or one poll for two disputes, so that one ruling settles another market. | steal | The poll must be minted in the disputing transaction, which spends exactly one assertion (I5). | `audit_m02_dispute_fails_with_an_existing_poll`, `audit_m02_dispute_fails_for_two_assertions_at_once` |
| A poll whose options are reordered, so that the voters' choice maps to another ruling; a poll already voting; a court other than the poll minted. | steal | Exact `results` order, `Draft` status, `court = proposal` (I5). | `dispute_fails_with_options_in_another_order`, `dispute_fails_with_a_poll_already_voting`, `dispute_fails_naming_another_poll_as_its_court` |
| Snipe the court: end the poll in a transaction that does not apply the ruling, so that it can never be applied. | halt, steal | The ruling is a permanent receipt minted whenever the poll ends with a winner; `Rule` reads it at any later time (I6, I8). | `audit_m03_a_ruling_applies_after_the_poll_was_closed_elsewhere`, `the_effect_refuses_to_run_without_minting_its_receipt` |
| Forge a ruling: mint a receipt for a losing option, for another poll, outside a poll closure, twice, or move a receipt away from its court. | steal | §8 (I6); `Rule` looks for the receipt only at the ruling scripts' addresses (I8). | `a_losing_ruling_cannot_leave_a_receipt`, `the_receipt_must_be_named_after_the_poll`, `no_receipt_without_a_closing_poll`, `one_receipt_per_transaction`, `no_receipt_when_two_polls_close_together`, `the_receipt_must_stay_at_the_court`, `rule_fails_with_a_receipt_away_from_its_court`, `rule_fails_with_the_receipt_of_another_poll` |
| Rule against the ruling, pay the losing party, rule without a receipt, or rule on an undisputed assertion. | steal | §5.5 (I8). | `rule_fails_resolving_against_the_ruling`, `rule_fails_paying_the_losing_party`, `rule_fails_without_a_receipt`, `rule_fails_for_a_pending_assertion` |
| Double satisfaction of bond payouts: one output counted for two assertions, or for both parties of one. | steal | Payouts are tagged with the assertion's own output reference (unique) or `ForfeitOf { assertion: id }`; parties at the same address are paid through one check (I10). | `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline`, `a_self_dispute_returns_the_whole_pot_after_the_claim_deadline` |
| Mint an assertion NFT without an assertion, or keep the NFT when concluding. | steal | I1. | `retire_cannot_mint`, `finalize_fails_keeping_the_nft`, `withdraw_fails_without_burning_the_nft` |
| Franken address or token dust on an assertion UTxO. | steal, block use | Canonical address and exact value at `Assert`; the continuation keeps address and non-ada value, without a reference script (I1). | `assert_fails_at_a_franken_address`, `assert_fails_with_dust_in_the_assertion` |
| Assert on a market that does not use the resolver, or that is already resolved. | steal | I3. | `assert_fails_for_a_market_resolved_by_a_key`, `assert_fails_for_a_resolved_market` |
| Settings tampering by the operator: change the bond, liveness, court window or treasury of live markets, or pause or close Settings to block assertions and resolutions. | steal, halt | Nothing in the resolver or the court reads Settings; the values come from the market, fixed at its creation (I15). | `assert_needs_no_settings`, `a_wrong_claim_forfeits_its_bond_to_the_market_treasury` |
| Nobody finalizes and no court rules. | halt | After `resolve_deadline` (or `claim_deadline` for a dispute without a receipt) every assertion can be withdrawn (I9), and the market settles as `Invalid` ([`shares.md`](shares.md) I6). | `an_unfinalized_claim_gets_its_bond_back_after_the_deadline`, `a_court_that_never_ruled_returns_each_bond_after_the_claim_deadline`, `timeout_refunds_after_the_deadline` |
| Unregister the resolver's or a court's stake credential so that its withdraw-0 becomes impossible. | block use | The publish handlers accept only registration (I14). | `the_stake_credential_can_never_be_deregistered` |
| Contention on one assertion UTxO. | slow down | Each assertion is its own UTxO, and any number can exist per market. | by construction |

## 13. Assumptions and known limits

- **Registered stake credentials.** `Script(resolver_hash)` must be
  registered before the first `Finalize`, `Rule`, or seat action, and each
  court instance before a poll naming it as winner can be ended. Their
  deposits stay locked: unregistration is refused.
- **`court_window` covers the court and a liveness window (governance
  assumption).** A dispute late in the liveness window is accepted only if
  the DAO's `draft_length + voting_length + tally_length` plus the market's
  `liveness` fit within `court_window` (§10). Settings documents
  `court_window` that way, and a deployment checks it against the DAO's
  settings; no validator compares them. If `court_window` is shorter, the
  last part of each liveness window cannot be disputed.
- **The DAO is the court, and its settings are privileged (R-05).** The DAO's
  settings authority decides the `create` threshold, the phase lengths and the
  `execute` threshold, and they apply to every poll opened after a change,
  including the courts of live markets. Lengthening the phases beyond what the
  timing check allows refuses every new dispute; raising the `create`
  threshold above a seat's stake makes that seat unusable. The DAO's
  stakeholders must also accept the draft and vote.
- **Dead polls (R-03).** A poll that is rejected, tied, or below the
  `execute` threshold leaves no receipt; the dispute is split after
  `claim_deadline`, each side taking its own bond, and no ruling reaches the
  market.
- **Court seats.** A seat's stake is what its creator deposited until it
  holds 16 locks; only then can anyone top it up. Its staked tokens can never
  be withdrawn. A seat is a single UTxO, so disputes that use the same seat
  follow one another, one per transaction, and a dispute built on a seat UTxO
  that has since been spent must be rebuilt. Once a seat holds 16 or more
  locks, deposits are possible and can spend it between disputes. Disputers
  with their own DAO stake do not need a seat, and anyone can open another
  seat.
- **Plain UTxOs at the resolver's address.** Whoever spends one with
  `OpenSeat` decides where its lovelace goes; the only condition is that a
  seat named after it is created in the same transaction.
- **Late rulings.** A receipt minted after `resolve_deadline` decides the
  bonds but not the market, which settles as `Invalid`.
- **The receipt must be shown in time.** After `claim_deadline`, a disputed
  assertion of an unresolved market can be split without showing its court's
  receipt, even if one exists; the side the ruling favors withdraws with the
  receipt before then.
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
  handler approves exactly the transactions of §7, and a court instance's
  withdraw handler approves any transaction that mints one token under its
  policy, which its mint handler allows only when it wins a poll. A contract
  that uses either credential as its own authorizer (for example as a market
  resolver or an order owner) inherits exactly those approvals.
