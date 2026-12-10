# Market: Specification

> Contract: `market` (`on-chain/validators/market.ak`; logic in
> `on-chain/lib/moiety/market.ak`, helpers in `utils.ak`). Conventions (time
> phrases, tagged payments, canonical addresses, encodings) are in
> [`README.md`](README.md) §5.

## 1. Purpose

A market is a one-shot NFT, the **market NFT**, held in a **market UTxO** at
the canonical market address. The UTxO's datum carries the market's terms,
fixed at creation, and its outcome, written once by the market's resolver.

The market UTxO is touched by at most two transactions in its life: the one
that creates it and the one that resolves it. Every other contract (shares,
resolver) reads it as a reference input, so trading never contends on it.

The validator has two handlers:

- **mint**: creates a market (mints its NFT, checks its terms, and copies the
  fee, the treasury and the resolution parameters from Settings into them);
- **spend**: resolves a market (writes the outcome, never reading Settings).

Once created, a market depends on Settings for nothing: everything later
transactions need from Settings was copied into its datum at creation.

## 2. Parameters

| Parameter | Type | Meaning |
|---|---|---|
| `settings_policy` | `PolicyId` | Policy id of the Settings NFT. |
| `settings_token_name` | `AssetName` | Asset name of the Settings NFT. |

The script hash `market_policy` is the policy id of every market NFT and the
payment credential of every market UTxO. Constants used (`utils.ak`):

| Constant | Value | Meaning |
|---|---|---|
| `max_fee_bps` | `1000` | Highest fee: 10% of a winning payout. |
| `min_bond` | `1_000_000` (lovelace) | Lowest bond a market can carry. |
| `min_liveness` | `10_000` (ms) | Shortest liveness a market can carry. |
| `min_claim_window` | `10_000` (ms) | Lowest Settings `min_claim_window` under which markets can be created. |

## 3. Tokens

**Market NFT** `(market_policy, market)`, where `market` is the 28-byte market
id `derive_id(seed)` of the seed UTxO spent at creation.

- **Supply.** The mint handler accepts only a mint of exactly `+1` of one
  name, `derive_id(seed)`, with `seed` spent in the same transaction. It has no
  burn path, so a market NFT is never burned, and a market id can never be
  minted again (I1).
- **Custody.** The NFT is minted into the market UTxO at the canonical market
  address, alongside nothing but ada. The only spend (`Resolve`) recreates the
  UTxO at the same address with the same non-ada value. The NFT therefore
  never leaves the market UTxO (I2).

## 4. State

### 4.1 Market UTxO

- **Address:** the canonical address of `market_policy` (no stake credential).
- **Value:** ada and exactly one market NFT, nothing else.
- **Datum:** inline `MarketDatum`. No reference script.

`MarketDatum` (constructor 0):

| Field | Type | Meaning | Checked at creation |
|---|---|---|---|
| `question` | `ByteArray` | Commitment to the canonical question document (its `blake2b_256` hash; the document is kept off-chain). Pins the wording and the resolution source. | Exactly 32 bytes. |
| `collateral` | `AssetClass` | The asset backing shares. | Lovelace `("", "")`, or a 28-byte policy with a name of at most 32 bytes. |
| `unit` | `Int` | Collateral base units paid per winning share. | `unit > 0` and `unit` even. |
| `close_time` | `Int` (ms) | Complete sets can be minted only by a transaction that ends by this instant. | The creating transaction ends by `close_time`; `close_time < resolve_deadline`; `resolve_deadline − close_time > liveness + court_window`. |
| `resolve_deadline` | `Int` (ms) | The resolver may act only by this instant. A market unresolved after it is `Invalid`. | `resolve_deadline < claim_deadline`; `claim_deadline − resolve_deadline >=` Settings `min_claim_window`, which must itself be at least the constant `min_claim_window` (10 s). |
| `claim_deadline` | `Int` (ms) | After this instant the market's vaults can be swept to the market's `treasury`. | See `resolve_deadline`. |
| `resolver` | `Credential` | Who declares the outcome: a key, or a script (a multisig, a DAO, a smart wallet, or the Moiety resolver). | `VerificationKey(h)` or `Script(h)` with `h` of 28 bytes. |
| `fee_bps` | `Int` | Fee on winning payouts, in basis points of 10000. | Equal to Settings `fee_bps`; `0 <= fee_bps <= 1000`. |
| `treasury` | `Address` | Receives this market's sweeps and forfeited bonds. | Equal to Settings `treasury`; well formed (see below). |
| `bond` | `Int` (lovelace) | The exact bond of an assertion, and of a dispute, about this market. | Equal to Settings `bond`; `bond >= min_bond` (1 ada). |
| `liveness` | `Int` (ms) | How long an undisputed assertion about this market waits before it can finalize. | Equal to Settings `liveness`; `liveness >= min_liveness` (10 s). |
| `court_window` | `Int` (ms) | Time reserved after the liveness window for a disputed assertion's court. | Equal to Settings `court_window`; `court_window >= 0`. |
| `outcome` | `Option<Outcome>` | `None` until resolved; then `Some(o)`, never changed again. | `None`. |

Every field except `outcome` is immutable (I9).

A **well-formed address** (`utils.well_formed_address`) has a 28-byte payment
credential hash and either no stake credential or an inline stake credential
with a 28-byte hash (no stake pointer).

The sanity checks on `fee_bps`, `treasury`, `bond`, `liveness`,
`court_window`, and on Settings `min_claim_window` and `creation_fee`
(`creation_fee >= 0`), hold whatever Settings says: a Settings value outside
them blocks market creation rather than reaching a market.

### 4.2 Redeemers

| Purpose | Type | Redeemer | Fields |
|---|---|---|---|
| mint | `MarketMint` | `CreateMarket` (0) | `seed: OutputReference` (must be spent; the market id derives from it), `output_index: Int` (index of the market UTxO among the outputs) |
| spend | `MarketSpend` | `Resolve` (0) | `outcome: Outcome`, `output_index: Int` (index of the continuation among the outputs) |

### 4.3 State machine

```
CreateMarket   ⊥ ─────────────────────────────────────────► Open (outcome = None)

Resolve        Open, starts from close_time,
               ends by resolve_deadline,
               resolver authorizes  ──────────────────────► Resolved(o) (outcome = Some(o))

               Open after resolve_deadline: no transition is possible any more;
               the shares policy treats the market as Invalid (shares.md §4).

               Resolved(o): terminal; Resolve requires outcome = None.
```

## 5. Transactions

### 5.1 Create market

Creates the market NFT and the market UTxO, and pays the creation fee.

**Scripts executed:** `market` mint handler, redeemer
`CreateMarket { seed, output_index }`.

| | |
|---|---|
| **Inputs** | The UTxO `seed` (at any address). Any others. |
| **Reference inputs** | The Settings UTxO (README §3.1). |
| **Mint** | Under `market_policy`: exactly one token, `(market, +1)` with `market = derive_id(seed)`. Nothing else under `market_policy`. |
| **Outputs** | (1) At `output_index`: the canonical market address; value = ada plus exactly the new market NFT; inline `MarketDatum` satisfying every check of §4.1; no reference script. (2) A tagged payment to Settings `treasury` with tag `CreationFee { market }`, totalling at least Settings `creation_fee` lovelace (README §5.2). |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Ends by the new datum's `close_time`. |
| **Constraints** | Settings `paused` is `False`. The datum's `fee_bps`, `treasury`, `bond`, `liveness` and `court_window` equal the Settings values of the same name, and every check of §4.1 holds, including the windows against Settings `min_claim_window`. |

The creation fee is lovelace only; Settings `creation_fee` must be at least
0. When it is 0, no fee output is needed.

### 5.2 Resolve market

Writes the outcome into the market datum. Settings is not read and `paused`
has no effect.

**Scripts executed:** `market` spend handler, redeemer
`Resolve { outcome, output_index }`. If the datum's `resolver` is `Script(h)`:
also `h`'s withdraw handler (for the Moiety resolver: [`resolver.md`](resolver.md) §7).

| | |
|---|---|
| **Inputs** | The market UTxO being resolved: at the market address, holding exactly one token under `market_policy` (its market NFT), with an inline `MarketDatum` whose `outcome` is `None`. |
| **Reference inputs** | None read. |
| **Mint** | None required. |
| **Outputs** | At `output_index`: an output at the same address as the spent input; with the same non-ada value (the market NFT); at least the input's lovelace; inline datum equal to the spent datum with `outcome` replaced by `Some(outcome)` and every other field unchanged; no reference script. |
| **Withdrawals** | If `resolver = Script(h)`: an entry keyed by `Script(h)` (the withdraw-0 convention; any amount). |
| **Signatories** | If `resolver = VerificationKey(h)`: `h` among `extra_signatories`. |
| **Validity range** | Starts from `close_time` and ends by `resolve_deadline`. |
| **Constraints** | The spent datum's `outcome` is `None`. |

A UTxO at the market address that does not hold exactly one token under
`market_policy` is not a market: it can never be resolved, and no other
contract ever reads it (§5.3).

### 5.3 Reading a market

The shares policy, the vault validator and the resolver read a market's datum
with `utils.find_market(reference_inputs, market_policy, market)`:

1. Take the first reference input whose payment credential is
   `Script(market_policy)` and whose value holds exactly one
   `(market_policy, market)` token.
2. Its datum must be inline and decode as `MarketDatum`.

Since the NFT is unique (I1) and never leaves the market UTxO (I2), the datum
read this way is the market's authoritative state at the time of the
transaction. `find_market` looks at reference inputs only, never at a market
UTxO being spent (resolved) in the same transaction.

## 6. Invariants

| # | Invariant | Tests |
|---|---|---|
| I1 | **One market per seed.** A market NFT is minted only as `+1` of `derive_id(seed)` with `seed` spent in the same transaction, alone under `market_policy`. A second NFT for the same id, a second token in the same mint, or a burn is refused. | `create_market`, `create_fails_without_spending_the_seed`, `create_fails_minting_a_second_nft`, `create_fails_minting_two_copies`, `derive_id_differs_per_seed` |
| I2 | **NFT custody.** The market UTxO is created at the canonical market address with only ada and the NFT; only a UTxO holding exactly one token under `market_policy` can be resolved, and its continuation keeps the same address and the same non-ada value, with no reference script. | `create_fails_at_a_franken_address`, `create_fails_with_dust_in_the_market_utxo`, `resolve_fails_moving_the_nft_away`, `resolve_fails_to_a_franken_continuation`, `resolve_keeps_the_canonical_address`, `resolve_fails_for_a_utxo_without_the_market_nft` |
| I3 | **Well-formed terms.** A created market has `outcome = None`, a 32-byte question, a valid collateral asset, a positive even unit, and a resolver with a 28-byte hash. | `create_market_with_token_collateral`, `create_fails_with_odd_unit`, `create_fails_with_zero_unit`, `create_fails_with_outcome_preset`, `create_fails_with_short_question_hash`, `create_fails_with_malformed_resolver`, `create_fails_with_malformed_collateral` |
| I4 | **Settings snapshot.** A market's `fee_bps`, `treasury`, `bond`, `liveness` and `court_window` equal the Settings values at creation. They never change afterwards (I9), so later Settings changes never reach a live market. | `create_fails_with_fee_different_from_settings`, `create_fails_with_a_treasury_other_than_settings`, `create_fails_with_a_bond_other_than_settings`, `create_fails_with_a_liveness_other_than_settings`, `create_fails_with_a_court_window_other_than_settings` |
| I5 | **Floors whatever Settings says.** `0 <= fee_bps <= 1000`, `treasury` well formed, `bond >= min_bond`, `liveness >= min_liveness`, `court_window >= 0`, Settings `min_claim_window >= min_claim_window` (the constant) and Settings `creation_fee >= 0`; otherwise no market can be created. | `create_fails_with_fee_above_cap`, `create_fails_with_a_malformed_treasury`, `create_fails_when_settings_carry_a_zero_bond`, `create_fails_when_settings_carry_a_zero_liveness`, `create_fails_with_a_bond_below_the_floor`, `create_fails_with_a_liveness_below_the_floor`, `create_fails_when_settings_carry_a_tiny_claim_window`, `create_fails_when_settings_carry_a_negative_creation_fee`, `create_at_the_floors` |
| I6 | **Room for resolution and for claims.** At creation `close_time < resolve_deadline < claim_deadline`, `resolve_deadline − close_time > liveness + court_window`, and `claim_deadline − resolve_deadline >= min_claim_window`. | `create_fails_with_deadlines_out_of_order`, `create_fails_when_the_resolve_window_cannot_fit_a_court`, `create_with_the_shortest_window_that_fits_a_court`, `create_fails_with_a_short_claim_window` |
| I7 | **Creation is gated by Settings.** Creation requires the Settings reference input, `paused = False`, and a creation fee paid to the Settings treasury under this market's tag. | `create_fails_while_paused`, `create_fails_without_settings_reference`, `create_fails_without_creation_fee`, `create_fails_with_fee_tagged_for_another_market`, `create_fails_with_untagged_fee` |
| I8 | **Created before close.** The creating transaction ends by `close_time`. | `create_fails_after_close` |
| I9 | **Immutable terms, outcome written once.** `Resolve` requires `outcome = None` and produces the same datum with only `outcome` set, to the redeemer's outcome. | `resolve_fails_twice`, `resolve_fails_rewriting_the_terms`, `resolve_fails_declaring_a_different_outcome_than_recorded` |
| I10 | **Only the resolver resolves.** `Resolve` requires the `resolver` credential to be satisfied (key signature or script withdrawal). | `resolve_yes_by_the_resolver_key`, `resolve_invalid_by_the_resolver_key`, `resolve_by_a_script_resolver_withdrawal`, `resolve_fails_without_the_resolver_signature`, `resolve_fails_for_a_script_resolver_that_did_not_run` |
| I11 | **Resolution window.** `Resolve` starts from `close_time` and ends by `resolve_deadline`; a range that merely reaches past either instant is refused. | `resolve_fails_when_the_range_starts_before_close`, `resolve_fails_after_the_deadline` |
| I12 | **Resolution ignores Settings.** `Resolve` reads no reference input; neither the absence of Settings nor `paused` affects it. | `resolve_yes_by_the_resolver_key` (no reference inputs) |
| I13 | **Composability.** The validator asserts only about its own input and the output at `output_index`, the seed input and its own mint (at creation), the Settings reference input and the tagged treasury payment (at creation), the validity range, and the resolver's authorization. It never asserts the number of inputs or outputs, or unrelated value. | by construction |

## 7. Threat model

Attacker goals considered: **steal** (take collateral or bonds that are not
theirs, or make a market pay out on terms it was not created with), **block
others** (stop someone else's resolution or trade), **halt** (stop the
protocol), **block use** (make a market unusable or expensive to use), **slow
down** (create contention). R-labels refer to the protocol's audit
([`resolver.md`](resolver.md) §12).

| Attack | Goal | Mitigation | Tests |
|---|---|---|---|
| Mint a second NFT for an existing market id, or a second token next to it, so that readers see forged terms. | steal | One-shot seed; exactly one `+1` token; readers require quantity 1 at the market address (I1, §5.3). | `create_fails_without_spending_the_seed`, `create_fails_minting_a_second_nft`, `create_fails_minting_two_copies` |
| Datum hijacking at resolution: rewrite `unit`, `collateral`, deadlines, `resolver` or a snapshotted value while resolving, or record an outcome other than the redeemer's. | steal | Continuation datum must equal the spent datum with only `outcome := Some(redeemer outcome)` (I9). | `resolve_fails_rewriting_the_terms`, `resolve_fails_declaring_a_different_outcome_than_recorded` |
| Resolve twice, overwriting a recorded outcome. | steal | `Resolve` requires `outcome = None` (I9). | `resolve_fails_twice` |
| Resolve without the resolver. | steal | `is_authorized(resolver, …)` (I10). | `resolve_fails_without_the_resolver_signature`, `resolve_fails_for_a_script_resolver_that_did_not_run` |
| Resolve a look-alike UTxO without the market NFT (to confuse readers or a script resolver). | steal | `Resolve` requires exactly one token under `market_policy` in the spent UTxO (I2). | `resolve_fails_for_a_utxo_without_the_market_nft` |
| Wrong end of the validity window: a resolution whose range starts before `close_time` but reaches past it, or a creation whose range reaches past `close_time`. | steal | Resolution reads the lower bound for `close_time`; creation reads the upper bound (I8, I11). | `resolve_fails_when_the_range_starts_before_close`, `create_fails_after_close` |
| Resolution/refund race: resolve after the deadline, when holders may already be redeeming as `Invalid`. | steal | `Resolve` ends by `resolve_deadline`; refunds start after it ([`shares.md`](shares.md) I6). The two windows are disjoint. | `resolve_fails_after_the_deadline`, `timeout_fails_when_the_range_starts_before_the_deadline` |
| Franken address: create the market UTxO, or resolve it into, an address with a foreign stake credential (to collect its staking rewards or move the NFT away). | steal, block use | Creation requires the canonical address; the continuation keeps the input's address (I2). | `create_fails_at_a_franken_address`, `resolve_fails_to_a_franken_continuation`, `resolve_fails_moving_the_nft_away`, `resolve_keeps_the_canonical_address` |
| Token dust or a reference script in the market UTxO, making every read and the resolution larger. | block use | Exact non-ada value (only the NFT) and no reference script at creation and in the continuation (I2). | `create_fails_with_dust_in_the_market_utxo` |
| Double satisfaction of the creation fee: one payment counted for two markets, or an untagged payment. | steal (from the treasury) | One market per transaction (I1), and the fee must be tagged `CreationFee { market }` (I7). | `create_fails_with_fee_tagged_for_another_market`, `create_fails_with_untagged_fee`, `create_fails_without_creation_fee` |
| Double satisfaction of the continuation: resolve two markets into one output. | steal | Each continuation must carry its input's non-ada value, i.e. its own market NFT. | no test |
| Settings tampering by the operator: change the fee, the treasury, the bond, the liveness or the court window of a live market, or block its resolution by pausing or closing Settings. | steal, halt | All five values are copied into the datum at creation and never change; the windows are checked at creation (I4, I6, I9); `Resolve` never reads Settings (I12). Pause and Settings only gate creation (I7). | `create_fails_with_fee_different_from_settings`, `create_fails_with_a_treasury_other_than_settings`, `create_fails_with_a_bond_other_than_settings`, `create_fails_while_paused`, `resolve_yes_by_the_resolver_key` |
| R-07. Nominal floors: Settings carrying values that would break new markets, such as a fee above the cap, a malformed treasury, a bond or liveness so small that resolution becomes free or undisputable, a claim window of almost nothing, or a negative creation fee. | steal, halt | Floors checked at creation against constants, whatever Settings says (I5). | `create_fails_with_fee_above_cap`, `create_fails_with_a_malformed_treasury`, `create_fails_with_a_bond_below_the_floor`, `create_fails_with_a_liveness_below_the_floor`, `create_fails_when_settings_carry_a_tiny_claim_window`, `create_fails_when_settings_carry_a_negative_creation_fee` |
| A market whose resolve window cannot fit liveness plus a court, so it can only end `Invalid`; or whose claim window leaves winners no time before a sweep. | halt, steal | Window checks at creation (I6). | `create_fails_when_the_resolve_window_cannot_fit_a_court`, `create_fails_with_a_short_claim_window` |
| Settings substitution: present another Settings-like UTxO. | steal | Settings is located by the policy id and NFT name fixed as validator parameters (README §3.1). | `create_fails_without_settings_reference` |
| "One withdraw-0 satisfies every check": a script resolver's single withdrawal authorizes every market in the transaction that names it. | steal | The market accepts any authorizing withdrawal; the script resolver must check every resolution it approves. The Moiety resolver does ([`resolver.md`](resolver.md) I11). | `resolve_by_a_script_resolver_withdrawal`, `refuses_a_second_market_riding_on_one_assertion` |
| Malformed terms that would break settlement: an odd `unit` (inexact half-unit refunds), a zero `unit`, inverted deadlines, a preset outcome. | steal, block use | Creation checks (I3, I6). | see I3, I6 |
| The resolver never acts. | halt | Past `resolve_deadline` the market is `Invalid` for the shares policy, without any action on the market UTxO ([`shares.md`](shares.md) I6). | `timeout_refunds_after_the_deadline` |
| Contention on the market UTxO. | slow down | The market UTxO is spent once (resolution); every other use is a reference input. | by construction |

## 8. Assumptions and known limits

- **The resolver is trusted for the outcome.** Within the window, the
  resolver can record any outcome, including `Invalid`. Holders and makers
  must check a market's `resolver` (and, for a script, what that script
  approves) before taking a position.
- **The question is a commitment only.** The validator checks that
  `question` is 32 bytes; the document it commits to is kept and published
  off-chain.
- **No cancellation, no closing.** A market cannot be cancelled, and the
  market UTxO is never destroyed: its ada stays locked. A market unresolved by
  `resolve_deadline` can never be spent again.
- **The creator chooses the windows** within the bounds of §4.1:
  `close_time` no earlier than the creating transaction's upper bound, a
  resolution window longer than `liveness + court_window`, and a claim window
  of at least the Settings `min_claim_window`. Whether `court_window` is long
  enough for the DAO court to decide a dispute depends on the DAO's settings,
  which no Moiety validator compares with it; disputes check the DAO's
  timing against `resolve_deadline` instead ([`resolver.md`](resolver.md)
  §10).
- **Settings is needed to create markets.** If the Settings UTxO is closed
  (the Settings applier can close it, burning its NFT for good), no market can
  ever be created again; existing markets are unaffected. A Settings value
  outside the floors of I5 blocks every creation. The creation fee goes to the
  treasury in Settings at creation, which is also the treasury the market
  keeps.
- **UTxOs at the market address without a market NFT** can be created by
  anyone. They are never read by other contracts and can never be spent.
- **Script resolvers need a registered stake credential**, since the
  withdraw-0 convention withdraws from that credential's reward account.
