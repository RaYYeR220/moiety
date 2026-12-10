# Moiety: Protocol Specification

> Status: Draft. On-chain code: `on-chain/validators/*.ak` (thin wrappers) and
> `on-chain/lib/moiety/*.ak` (logic). This folder states what the contracts
> do. The on-chain code is correct insofar as it matches this specification;
> if the two disagree, one of them is wrong, and the disagreement is resolved
> explicitly rather than by silently picking one.

## 1. Summary

Moiety is a set of Cardano validators for binary (YES/NO) prediction markets.
It keeps settlement and pricing apart, following the conditional-token design:

- **Markets.** A market is a one-shot NFT whose UTxO carries the market's
  immutable terms (question hash, collateral asset, unit, deadlines, resolver,
  and the fee, treasury, bond, liveness and court window copied from Settings
  at creation) and, once, its outcome: `YesWins`, `NoWins` or `Invalid`.
- **Complete sets and sharded vaults.** Depositing one `unit` of collateral
  mints a complete set: one YES share and one NO share. Before settlement a
  complete set burns back for one unit. After settlement a winning share pays
  one unit less the market's fee, a losing share nothing, and under `Invalid`
  every share pays exactly half a unit. Collateral sits in any number of vault
  UTxOs tagged with the market id, so minters and redeemers do not contend on
  one UTxO. One minting policy does all the accounting, per market.
- **A batcherless order book.** Makers rest limit orders (a bid or an ask for
  one side of one market) at a script address; anyone fills them, partially or
  wholly, at the order's price or better for the maker, until the market is
  settled. Matching a YES bid with a NO bid whose prices add up to at least
  one unit is two ordinary fills plus a complete-set mint in the same
  transaction: the mint-match comes from composing the book with the shares
  policy, and neither validator refers to the other.
- **An optimistic resolver with a DAO court.** A market may name the Moiety
  resolver script as its resolver. Anyone may then assert an outcome with the
  market's bond; an assertion nobody disputes during its liveness window
  stands. A dispute locks the same bond and, in the same transaction, opens
  its court: a poll of a contracts-library DAO whose three options are three
  court ruling scripts. The protocol owns DAO stake positions, court seats,
  that can open such a poll for any disputer. The winning ruling script leaves
  a permanent receipt, which resolves the market; the side it agrees with
  takes back its bond plus half of the other side's, and the market's
  treasury takes the remaining half.

A market still unresolved after its `resolve_deadline` is treated as
`Invalid` by the shares policy. After its `claim_deadline`, whatever remains
in the market's vaults can be swept to the treasury recorded in the market.

Moiety implements the contracts-library explorations "Prediction Market:
Conditional-Token Settlement" and "P2P Swaps: Distributed Order Book", with
these departures: collateral is sharded across vault UTxOs and accounted for
by the share minting policy rather than held in one redemption UTxO per
market; the order owner is a datum-level `Credential` and orders carry no
discovery beacons; the `previous` field of an order plays the role of the
exploration's `prev_input` guard; and resolution may go through a bonded,
disputable assertion decided by a DAO poll.

## 2. Validators and parameter chain

| Validator | Purposes | Parameters | Guards | Spec |
|---|---|---|---|---|
| `market` | mint, spend | `settings_policy`, `settings_token_name` | Market NFTs and market UTxOs | [`market.md`](market.md) |
| `shares` | mint, spend | `market_policy`, `settings_policy`, `settings_token_name` | YES/NO shares and collateral vaults | [`shares.md`](shares.md) |
| `book` | spend | `market_policy`, `shares_policy` | Resting orders | [`book.md`](book.md) |
| `resolver` | mint, spend, withdraw, publish | `market_policy`, `proposal_policy`, `stake_policy`, `court: CourtEffects` | Assertion NFTs, assertion UTxOs, plain UTxOs at its address (spent only to open court seats), and the withdraw-0 that authorizes resolutions and court seat actions | [`resolver.md`](resolver.md) |
| `court` | mint, withdraw, spend, publish | `proposal_policy`, `_ruling: Ruling` | One DAO effect script per ruling (three instances) and its permanent receipts | [`resolver.md`](resolver.md) §8 |

Every validator also has an `else` handler that fails, so any purpose not
listed above is refused. The `court` spend handler refuses every spend.

A validator's script hash is also its minting policy id (where it mints), the
payment credential of its UTxOs, and its stake credential (where it has a
withdraw handler). The names used throughout this specification are:

| Name | Is |
|---|---|
| `market_policy` | hash of `market` |
| `shares_policy` | hash of `shares` |
| `book_hash` | hash of `book` |
| `resolver_hash` | hash of `resolver` |
| `court.yes_wins`, `court.no_wins`, `court.invalid` | hashes of `court(proposal_policy, YesWins)`, `court(proposal_policy, NoWins)`, `court(proposal_policy, Invalid)` |
| `proposal_policy` | hash of the contracts-library DAO proposal validator, which is also its proposal NFT policy |
| `stake_policy` | hash of the contracts-library DAO stake validator, where DAO stake positions (and court seats) live |
| `settings_policy`, `settings_token_name` | policy id and NFT name of the contracts-library Settings instance |

Parameters form a chain: each hash depends on every hash before it.

```mermaid
flowchart LR
    S["Settings<br/>(settings_typed)"] --> M[market]
    S --> SH[shares]
    M --> SH
    M --> B[book]
    SH --> B
    M --> R[resolver]
    P["DAO proposal<br/>validator"] --> C["court x3<br/>(one per ruling)"]
    P --> R
    K["DAO stake<br/>validator"] --> R
    C --> R
```

An arrow `A → B` means that `B` takes the hash of `A` (for Settings: its
policy id and NFT name) as a parameter. Only `market` and `shares` take
Settings; the resolver and the court read everything they need from the
market. The resolver is not a parameter of any market-side script: a market
opts in by naming `Script(resolver_hash)` as the `resolver` in its datum. The
`_ruling` parameter of `court` is not read by its code; it exists so that the
three rulings compile to three distinct script hashes.

## 3. How the contracts-library is used

Moiety depends on `input-output-hk/contracts-library-aiken` v0.1.0.

### 3.1 Settings

Protocol parameters live in one contracts-library **Settings** instance of the
`settings_typed` validator (specified in the library's
`docs/settings/spec.md`). That validator is not part of Moiety's blueprint.
Its `current` value is

```
ProtocolSettings { params: ProtocolParams }
```

a single-field constructor, as `settings_typed` requires.

| `ProtocolParams` field | Type | Read by | Use |
|---|---|---|---|
| `paused` | `Bool` | market creation, share minting | `True` refuses new markets and new shares. Nothing else reads it. |
| `fee_bps` | `Int` | market creation | Copied into the new market; must lie in `[0, 1000]`. |
| `creation_fee` | `Int` (lovelace) | market creation | Minimum lovelace paid to `treasury` per new market. |
| `treasury` | `Address` | market creation | Receives the creation fee, and is copied into the new market, which sends its sweeps and forfeited bonds there. Must be well formed. |
| `bond` | `Int` (lovelace) | market creation | Copied into the new market: the exact bond of an assertion and of a dispute about it. Must be positive. |
| `liveness` | `Int` (ms) | market creation | Copied into the new market: how long an undisputed assertion waits. Must be positive. |
| `court_window` | `Int` (ms) | market creation | Copied into the new market: time reserved for a court after liveness. Must be non-negative. Documented as at least the DAO's draft, voting and tally lengths together; not compared with them on-chain. |
| `min_claim_window` | `Int` (ms) | market creation | Shortest allowed gap between a new market's `resolve_deadline` and `claim_deadline`. Must be non-negative. |

Every value a market depends on after its creation is copied into its datum
when it is created ([`market.md`](market.md) §4.1). Settings is read only to
create markets and to mint shares.

How a Moiety validator reads Settings (`utils.read_params`, built on the
library's `settings/utils.get_settings_datum`):

1. Take the first reference input whose value holds only ada and exactly one
   `(settings_policy, settings_token_name)` token.
2. Its datum must be inline and decode as `SettingsDatum`, and its `current`
   field must decode as `ProtocolSettings`. `next` and `next_apply` are
   ignored: a proposed change has no effect on Moiety until the Settings
   applier applies it.

`settings_policy` and `settings_token_name` are always validator parameters,
never read from a datum or redeemer, so no transaction can point a validator at
another Settings instance. If the Settings UTxO is absent from the reference
inputs, or its `current` does not decode as `ProtocolSettings`, market
creation and share minting fail and every other action is unaffected (§6).

### 3.2 Pluggable authorization

`authorization.is_authorized(credential, extra_signatories, withdrawals)`
decides:

- whether a market's `resolver` authorizes its `Resolve`
  ([`market.md`](market.md) §5.2);
- whether an order's `owner` authorizes its `Cancel` ([`book.md`](book.md)
  §5.3);
- inside the contracts-library DAO, whether a stake position's `owner`
  authorizes an action; for a court seat, the owner is the resolver
  ([`resolver.md`](resolver.md) §9).

A `VerificationKey(h)` credential is satisfied when `h` is among the
transaction's `extra_signatories`. A `Script(h)` credential is satisfied when
the transaction's withdrawals contain an entry keyed by `Script(h)`, whatever
its amount (the withdraw-0 convention: the ledger then runs `h`'s withdraw
handler, which must approve). One such withdrawal satisfies every check for
that credential in the transaction, so a script used as an authorizer must
itself decide what it approves. The Moiety resolver does
([`resolver.md`](resolver.md) §7).

### 3.3 DAO court

The resolver's court is a contracts-library **DAO** (specified in the
library's `docs/dao/spec.md`). Moiety uses four of its pieces:

- **Proposal creation.** `Dispute` requires a new proposal (poll) to be
  minted in the disputing transaction, under the DAO's own creation rules, and
  reads its output: status `Draft`, `results` equal to
  `[court.yes_wins, court.no_wins, court.invalid]` in that order,
  `start_time` equal to the dispute's time, and draft, voting and tally phases
  that leave a liveness window before the market's `resolve_deadline`.
- **Stake positions.** Creating a poll takes a stake position with enough
  stake. A disputer can use their own, or a **court seat**: a stake position
  owned by `Script(resolver_hash)`, which the resolver's withdraw-0 allows
  only to open the poll of the one dispute in the same transaction, or, once
  it holds 16 locks, to take a deposit. Anyone creates a seat by spending a
  plain ada UTxO at the resolver's address into a new stake position named
  after it.
- **Proposal closure.** The DAO's `EndProposal { winner: Some(effect) }`
  requires the winning effect's withdrawal; the DAO checks the declared winner
  against the tally.
- **Effect scripts.** Each `court` instance is a DAO effect script. Its
  withdraw handler demands that the same transaction mints its receipt, and its
  mint handler allows that only through the library's
  `effect.am_i_the_winner(proposal_policy, own_hash, tx)`: exactly one poll is
  closed in the transaction, declaring this script the winner. The receipt is
  named after the poll's NFT and stays at the court's address forever, where
  `Rule` and `Withdraw` read it as a reference input.

## 4. Lifecycle

The life of one market, as the shares policy sees it:

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Trading: CreateMarket
    Trading --> Trading: mint or burn complete sets, fill orders
    Trading --> Closed: close_time reached
    Closed --> Closed: burn complete sets, fill orders
    Closed --> Resolved: Resolve by the resolver, by resolve_deadline
    Closed --> TimedOut: resolve_deadline passed with no outcome
    Resolved --> Resolved: redeem shares, winners less fee
    TimedOut --> TimedOut: redeem shares as Invalid, half a unit each
    Resolved --> Sweepable: claim_deadline passed
    TimedOut --> Sweepable: claim_deadline passed
    Sweepable --> Sweepable: redeem from vaults not yet swept
    Sweepable --> [*]: Sweep vaults to the market's treasury
```

- **Trading.** Minting complete sets needs a validity range that ends by
  `close_time`, and Settings present and not paused.
- **Closed.** Only complete sets move (burns, one unit each); orders still
  fill until the market is resolved or its `resolve_deadline` is reached.
- **Resolved / TimedOut.** Shares only burn; payouts follow the outcome
  (`Invalid` when timed out). Winning payouts carry the market's fee;
  `Invalid` refunds carry none. Orders no longer fill.
- **Sweepable.** Vaults may be swept to the market's treasury in a
  transaction that mints and burns no shares. A vault not yet swept can still
  be released by a settlement.
- The market UTxO is spent at most once (by `Resolve`) and is never destroyed.

When the resolver is the Moiety resolver, `Resolve` happens inside the
`Finalize` or `Rule` transaction of an assertion; [`resolver.md`](resolver.md)
§4 has that state machine. In outline:

```mermaid
flowchart LR
    A["Assert<br/>(market bond)"] -->|no dispute by liveness_end| F["Finalize<br/>resolves the market"]
    A -->|dispute by liveness_end| D["Dispute<br/>(same bond; opens the DAO poll,<br/>own stake or a court seat)"]
    D --> V["DAO draft, vote, tally"]
    V -->|EndProposal with a winner| Rc["receipt minted<br/>by the winning ruling script"]
    Rc --> Ru["Rule<br/>resolves the market"]
    V -->|no winner| W["Withdraw after claim_deadline<br/>(each bond returned)"]
```

## 5. Conventions

### 5.1 Time

Scripts read the transaction's validity range. Times are POSIX milliseconds.
`lower` and `upper` are the values of the range's bounds; the validators
compare these values and ignore the bounds' inclusive flags. An infinite bound
never satisfies any of the following:

| Phrase | Meaning | Helper |
|---|---|---|
| ends by `t` | `upper` is finite and `upper <= t` | `utils.ends_by` |
| starts from `t` | `lower` is finite and `lower >= t` | `utils.starts_from` |
| starts after `t` | `lower` is finite and `lower > t` | `utils.starts_after` |
| `upper` used as a value | the finite upper bound; the action fails when it is infinite | `utils.upper_end` |

Rules that must hold before an instant read the upper bound, and rules that
must hold after an instant read the lower bound. Because the ledger includes a
transaction only inside its validity range, each rule then holds at the real
inclusion time. Assertions and disputes are stamped with the upper bound of
their own transaction.

### 5.2 Tagged payments

A **tagged payment** to address `A` with tag `T` is an output whose address
equals `A` exactly (payment and stake credential) and whose datum is inline
and equal to `T`. A rule of the form "pay at least `x` to `A` tagged `T`" sums
the relevant quantity over all such outputs. Every obligation has its own tag
(it names a market, an assertion, or a spent output reference), so one output
never counts towards two obligations.

| Tag | Data | Used for |
|---|---|---|
| `CreationFee { market }` | `TreasuryTag`, constructor 0 | creation fee of `market`, paid to the Settings treasury |
| `SweepOf { market }` | `TreasuryTag`, constructor 1 | sweep of `market`'s vaults, paid to the market's treasury |
| `ForfeitOf { assertion }` | `TreasuryTag`, constructor 2 | the forfeited bond of a wrong undisputed claim, or the half bond a decided dispute costs its loser, for the assertion whose NFT name is `assertion`, paid to its market's treasury |
| an `OutputReference` | the reference of a spent assertion UTxO | bond payouts of that assertion |

### 5.3 Addresses

The **canonical address** of a script `h` has payment credential `Script(h)`
and no stake credential (`utils.script_address`). A **franken address** has a
script's payment credential and a stake credential chosen by someone else. A
**well-formed address** (`utils.well_formed_address`) has a 28-byte payment
credential hash and either no stake credential or an inline stake credential
with a 28-byte hash; treasuries, proposers and disputers must be well formed.

### 5.4 Identifiers

`derive_id(seed) = blake2b_224(serialise_data(seed))` for an
`OutputReference` `seed`, a 28-byte string. Market ids and assertion ids are
derived from a seed UTxO that the minting transaction must spend, so each id
can be minted at most once. Court receipts are named after the DAO proposal
NFT of the poll they record.

### 5.5 Shared types

Ledger types use the standard Plutus V3 encodings. Moiety's own types are
constructors numbered in declaration order, with fields in declaration order:

| Type | Constructors (index) | Fields |
|---|---|---|
| `MarketId` | none (`ByteArray`, 28 bytes) | |
| `AssetClass` | `AssetClass` (0) | `policy: PolicyId`, `name: AssetName`. Lovelace is `("", "")`. |
| `Side` | `Yes` (0), `No` (1) | |
| `Outcome` (alias `Ruling`) | `YesWins` (0), `NoWins` (1), `Invalid` (2) | |
| `OrderKind` | `Bid` (0), `Ask` (1) | |
| `TreasuryTag` | `CreationFee` (0), `SweepOf` (1), `ForfeitOf` (2) | `market: MarketId`; `market: MarketId`; `assertion: ByteArray` |
| `ProtocolSettings` | (0) | `params: ProtocolParams` |
| `ProtocolParams` | (0) | `paused: Bool`, `fee_bps: Int`, `creation_fee: Int`, `treasury: Address`, `bond: Int`, `liveness: Int`, `court_window: Int`, `min_claim_window: Int` |
| `CourtEffects` | (0) | `yes_wins`, `no_wins`, `invalid`: `ScriptHash` |

`Option` is `Some` (0) / `None` (1); `Bool` is `False` (0) / `True` (1).
Each validator's datums and redeemers are specified in its own document.

## 6. Protocol-level properties

These follow from the per-validator invariants cited.

- **Solvency.** Until `claim_deadline`, the vaults of a market hold at least
  the face value of its outstanding shares under the outcome the market ends
  with, before fees ([`shares.md`](shares.md) I13).
- **One outcome per market.** The outcome is written once, inside
  `[close_time, resolve_deadline]`, by the market's resolver. An unresolved
  market is `Invalid` for every transaction that starts after the deadline and
  can no longer be resolved ([`market.md`](market.md) I9–I11,
  [`shares.md`](shares.md) I6).
- **Settings shapes future markets only.** Settings is read to create markets
  and to mint shares, nothing else. Burning, redeeming and refunding shares,
  sweeping vaults, resolving markets, filling and cancelling orders, and every
  resolver and court action read no Settings and ignore `paused`
  ([`market.md`](market.md) I12, [`shares.md`](shares.md) I4, I5, I11,
  [`resolver.md`](resolver.md) I15).
- **Terms are fixed when exposure starts.** A market's fee, treasury, bond,
  liveness and court window are fixed when it is created; an assertion's bond
  and liveness end are fixed when it is made. Later Settings changes reach
  neither ([`market.md`](market.md) I4, I9, [`resolver.md`](resolver.md) I2).
- **No trading on a known outcome.** Orders stop filling once their market is
  resolved or past its `resolve_deadline`, and they trade only in the
  market's collateral ([`book.md`](book.md) I6, I7).
- **Anyone can dispute.** A dispute needs a DAO stake position to open its
  court; court seats lend theirs to any disputer, and can do nothing else
  ([`resolver.md`](resolver.md) I5, I12, I13).
- **Losing a dispute costs half a bond.** Whenever a dispute is decided, the
  losing side's bond goes half to the winner and half to the market's
  treasury, so disputing one's own claim is never free
  ([`resolver.md`](resolver.md) I10).

## 7. Documents

- [`market.md`](market.md): market NFT, market terms, resolution.
- [`shares.md`](shares.md): complete sets, vaults, redemption, refunds,
  sweeps.
- [`book.md`](book.md): resting orders, fills, cancels, the mint-match.
- [`resolver.md`](resolver.md): assertions, disputes, the DAO court and its
  receipts, the resolution authorization, the court ruling scripts.

A change to a validator updates its document in the same change.
