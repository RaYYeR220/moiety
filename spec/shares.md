# Shares: Specification

> Contract: `shares` (`on-chain/validators/shares.ak`; logic in
> `on-chain/lib/moiety/shares.ak`, helpers in `utils.ak`). Conventions (time
> phrases, tagged payments, canonical addresses, encodings) are in
> [`README.md`](README.md) §5. Markets are specified in
> [`market.md`](market.md).

## 1. Purpose

The shares validator is the conditional-token settlement layer of every market
created under `market_policy`. It has two handlers:

- **mint** (the shares policy): mints and burns YES and NO shares and does all
  the collateral accounting, market by market;
- **spend** (the vault validator): guards **vault** UTxOs, which hold the
  collateral. A vault only checks that the policy runs and accounts for its
  market, or, after the market's `claim_deadline`, that it is swept to the
  market's `treasury`.

Solvency is enforced in one place, the policy. A market's collateral is
sharded over any number of vault UTxOs, so concurrent minters and redeemers
need not spend the same UTxO.

Payouts, per share burned:

| Market state | YES share | NO share | Complete set (YES + NO) |
|---|---|---|---|
| Unresolved, transaction not starting after `resolve_deadline` | burns only with a NO share | burns only with a YES share | `unit` |
| Resolved `YesWins` | `unit`, less fee | 0 | `unit`, less fee |
| Resolved `NoWins` | 0 | `unit`, less fee | `unit`, less fee |
| Resolved `Invalid`, or unresolved and the transaction starts after `resolve_deadline` | `unit / 2` | `unit / 2` | `unit` |

"Less fee" is computed per market and per transaction on the total winning
payout, as specified in §5.1. `Invalid` refunds, whether recorded by the
resolver or reached by timeout, carry no fee.

## 2. Parameters

| Parameter | Type | Meaning |
|---|---|---|
| `market_policy` | `PolicyId` | Policy id of the market NFTs; markets are read from reference inputs under it. |
| `settings_policy` | `PolicyId` | Policy id of the Settings NFT (read only when shares are minted). |
| `settings_token_name` | `AssetName` | Asset name of the Settings NFT (read only when shares are minted). |

The script hash `shares_policy` is the policy id of every share and the
payment credential of every vault. The vault validator uses only
`market_policy`. Constants used: `bps = 10000` (`utils.bps`).

## 3. Tokens

Shares of market `market` (a 28-byte market id):

| Share | Asset |
|---|---|
| YES | `(shares_policy, #"01" ++ market)` |
| NO | `(shares_policy, #"02" ++ market)` |

A share name is 29 bytes: a side byte followed by the market id
(`utils.share_name`). `utils.market_of_share` recovers the market id from a
29-byte name whose first byte is `0x01` or `0x02`, and returns nothing for any
other name. The policy refuses any mint or burn of a token under
`shares_policy` that is not a share of a market listed in the redeemer, so no
other name can ever exist under the policy (I7, I12).

## 4. State

### 4.1 Vault UTxO

A vault of market `market` is a UTxO whose payment credential is
`Script(shares_policy)` and whose datum is the inline `VaultDatum { market }`.

`VaultDatum` (constructor 0):

| Field | Type | Meaning |
|---|---|---|
| `market` | `MarketId` | The market whose collateral this vault holds. |

Every vault output of a listed market in a settlement transaction must be at
the canonical vault address (no stake credential), carry no reference script,
and hold nothing but lovelace and the market's collateral asset. Vault inputs
are recognised by payment credential and inline datum only.

A market's **collateral** is the total of its collateral asset over all its
vaults. Vaults have no other state: they are created by settlements and
consumed by settlements or sweeps.

### 4.2 Redeemers

| Purpose | Type | Redeemer | Fields |
|---|---|---|---|
| mint | `SharesMint` | `Settle` (0) | `markets: List<MarketId>`: every market whose shares are minted or burned, or whose vaults are released, in strictly ascending byte order. |
| spend | `VaultSpend` | `Release` (0) | none: the collateral moves under the policy's per-market accounting. |
| spend | `VaultSpend` | `Sweep` (1) | none: after the market's `claim_deadline`, the vault goes to the market's treasury. |

### 4.3 Market phases

The policy decides, per listed market and per transaction, which rule applies
from the market's `outcome` and the transaction's validity range:

```
outcome = None, range does not start after resolve_deadline:
    Unsettled   mint complete sets (only if the range ends by close_time,
                Settings present and not paused); burn complete sets
outcome = None, range starts after resolve_deadline:
    Timed out   settles as Invalid
outcome = Some(o):
    Settled(o)  shares only burn; payouts per o
```

Sweeping is separate (§5.2): it needs a range starting after `claim_deadline`
and no shares minted or burned in the transaction.

## 5. Rules

### 5.1 Minting policy (`Settle { markets }`)

The policy accepts a transaction when all of the following hold.

- **G1.** `markets` is not empty.
- **G2.** `markets` is strictly ascending in byte order, so no market is
  listed twice.
- **G3.** Every token minted or burned under `shares_policy` is a share
  (§3) of a market in `markets`.
- **G4.** Every market in `markets` satisfies the per-market rule below.

For a listed market `m`:

- `terms` is `m`'s market datum, read with `find_market` from the reference
  inputs ([`market.md`](market.md) §5.3); the transaction fails if it is
  absent. `c = terms.collateral`, `u = terms.unit`.
- `yes` and `no` are the net quantities of `m`'s YES and NO shares in the
  transaction's mint field: positive when minted, negative when burned, 0 when
  absent.
- `before` is the total of `c`, and the total lovelace, over the transaction
  inputs whose payment credential is `Script(shares_policy)` and whose datum
  is inline and equal to `VaultDatum { market: m }`.
- `after` is the same totals over the outputs whose payment credential is
  `Script(shares_policy)` and whose datum is inline and equal to
  `VaultDatum { market: m }`. Each such output must also be at the canonical
  vault address, carry no reference script, and hold nothing but lovelace and
  `c`; otherwise the transaction is refused.
- `delta = after.c − before.c` (the change in `m`'s collateral).

The per-market rule:

- **P0.** If `c` is not lovelace: `after.lovelace >= before.lovelace`.
- **P1.** Then, by case:

| `terms.outcome` | Validity range | Accepted when |
|---|---|---|
| `Some(o)` | any | `redeem(o)` |
| `None` | starts after `resolve_deadline` | `redeem(Invalid)` |
| `None` | does not start after `resolve_deadline`; `yes ≠ no` | never |
| `None` | does not start after `resolve_deadline`; `yes = no > 0` | Settings is readable (README §3.1), `paused = False`, the range ends by `close_time`, and `delta >= yes·u` |
| `None` | does not start after `resolve_deadline`; `yes = no <= 0` | `delta >= yes·u` |

`redeem(o)` holds when `yes <= 0`, `no <= 0` and `delta >= −(payout − fee)`,
where

```
payout = −yes·u                  if o = YesWins
         −no·u                   if o = NoWins
         (−yes − no)·u / 2       if o = Invalid     (exact: u is even)
fee    = floor(payout · terms.fee_bps / 10000)   if o = YesWins or NoWins
         0                                       if o = Invalid
```

`payout` is what the burned shares are worth, `payout − fee` is the most the
market's vaults may lose in the transaction, and the fee stays in the vaults.
Settings is read only in the minting case.

### 5.2 Vault validator

The spent vault must carry an inline datum, decoding as `VaultDatum`. A UTxO
at the vault address with no datum, or with a datum hash, is not a vault and
can never be spent.

**`Release`** is accepted when the transaction carries a redeemer for the
minting purpose of `shares_policy` (so the policy runs), that redeemer
decodes as `Settle { markets }`, and the vault's `market` is in `markets`.
The policy then accounts for the vault through `m`'s `before` totals.

**`Sweep`** is accepted when, with `m` the vault's `market`, `terms` its
market datum (from the reference inputs), and `swept` the totals of
`terms.collateral` and lovelace over the transaction inputs whose payment
credential is `Script(shares_policy)` and whose datum is inline and equal to
`VaultDatum { market: m }`:

- the range starts after `terms.claim_deadline`;
- nothing is minted or burned under `shares_policy`;
- a tagged payment to the market's own `terms.treasury` with tag
  `SweepOf { market: m }` totals at least `swept`'s collateral, in
  `terms.collateral`;
- if the collateral is not lovelace, that tagged payment also totals at least
  `swept`'s lovelace.

Each swept vault input runs this check; all of them compute the same totals.
A sweep does not read Settings.

## 6. Transactions

Each settlement transaction below may list several markets and combine the
shapes (§6.5). "Vault inputs of `m`" are spent with `Release`.

### 6.1 Mint complete sets

**Scripts executed:** `shares` mint handler (`Settle { markets }` with `m` in
`markets`); `shares` spend handler (`Release`) for each vault input.

| | |
|---|---|
| **Inputs** | Any funding inputs. Optionally vault inputs of `m`. |
| **Reference inputs** | The market UTxO of `m`; the Settings UTxO. |
| **Mint** | `+k` YES and `+k` NO of `m`, `k > 0`. |
| **Outputs** | Vault outputs of `m` (§4.1) such that `delta >= k·u`; for non-lovelace collateral, their lovelace is at least that of the vault inputs of `m`. The shares go anywhere. |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Ends by `close_time`. |
| **Constraints** | `m` is unresolved; Settings `paused = False`. |

### 6.2 Burn complete sets

Never reads Settings, so it works while paused and without Settings.

**Scripts executed:** as §6.1.

| | |
|---|---|
| **Inputs** | The shares to burn; vault inputs of `m`. |
| **Reference inputs** | The market UTxO of `m`. |
| **Mint** | `−k` YES and `−k` NO of `m`, `k > 0`. |
| **Outputs** | Vault outputs of `m` such that `delta >= −k·u` (at most `k·u` collateral leaves); for non-lovelace collateral, vault lovelace does not decrease. The released collateral goes anywhere. |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Any range that does not start after `resolve_deadline` (an unbounded range qualifies). |
| **Constraints** | `m` is unresolved. |

After `m` is settled, a complete set is burned as a redemption (§6.3, §6.4):
it pays `unit` less fee under `YesWins` or `NoWins`, and exactly `unit` under
`Invalid` (resolved or timed out).

### 6.3 Redeem after resolution

**Scripts executed:** as §6.1.

| | |
|---|---|
| **Inputs** | The shares to burn; vault inputs of `m`. |
| **Reference inputs** | The market UTxO of `m`, with `outcome = Some(o)`. |
| **Mint** | `−a` YES and `−b` NO of `m`, `a, b >= 0`, nothing minted for `m`. |
| **Outputs** | Vault outputs of `m` such that `delta >= −(payout − fee)` for `o` (§5.1); for non-lovelace collateral, vault lovelace does not decrease. |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Any. |
| **Constraints** | None beyond the above. Settings is not read. |

Losing shares burn for nothing: with `payout = 0`, `delta >= 0`.

### 6.4 Refund after the resolve deadline

An unresolved market is `Invalid` for any transaction that starts after its
`resolve_deadline`.

**Scripts executed:** as §6.1.

| | |
|---|---|
| **Inputs** | The shares to burn; vault inputs of `m`. |
| **Reference inputs** | The market UTxO of `m`, with `outcome = None`. |
| **Mint** | `−a` YES and `−b` NO of `m`, `a, b >= 0`. |
| **Outputs** | Vault outputs of `m` such that `delta >= −payout` with `o = Invalid` (half a unit per share, no fee); for non-lovelace collateral, vault lovelace does not decrease. |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Starts after `resolve_deadline`. |
| **Constraints** | None beyond the above. Settings is not read. |

### 6.5 Several markets; moving collateral between vaults

One `Settle` may list any number of markets (strictly ascending). Each listed
market is checked on its own `before`, `after`, `yes` and `no`, so one
market's collateral can never pay for another market's shares.

A listed market with `yes = no = 0` follows the same rule with `delta >= 0`:
its collateral can be split across vaults or merged, never reduced, and in a
non-lovelace market its vault lovelace never decreases. The ledger runs the
policy only when the transaction mints or burns at least one share, so moving
a market's collateral this way needs some share mint or burn in the same
transaction.

### 6.6 Sweep

**Scripts executed:** `shares` spend handler (`Sweep`) for each vault input.

| | |
|---|---|
| **Inputs** | Vault UTxOs of `m` (any number). |
| **Reference inputs** | The market UTxO of `m`. |
| **Mint** | Nothing under `shares_policy`. |
| **Outputs** | A tagged payment to the market's `treasury`, tag `SweepOf { market: m }`, totalling at least the collateral of the spent vaults of `m`, and, for non-lovelace collateral, at least their lovelace. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may sweep. |
| **Validity range** | Starts after `claim_deadline`. |
| **Constraints** | None on the market's outcome. Settings is not read. |

## 7. Invariants

| # | Invariant | Tests |
|---|---|---|
| I1 | **Complete sets only while unsettled.** For an unsettled market, any transaction mints or burns as many YES as NO shares. | `mint_fails_for_yes_only`, `mint_fails_unbalanced`, `burn_fails_for_one_side_before_resolution` |
| I2 | **Fully collateralised mints.** Minting `k` sets of `m` adds at least `k·unit` to `m`'s collateral, in any number of vault outputs. | `mint_complete_sets`, `mint_into_several_vault_shards`, `mint_on_top_of_an_existing_vault`, `mint_fails_undercollateralised`, `prop_mint_needs_full_collateral` |
| I3 | **Minting window.** Shares are minted only while the market is unresolved, by a transaction ending by `close_time`, with Settings present and `paused = False`. No share is ever minted after settlement, whatever is burned alongside. | `mint_fails_after_close`, `mint_fails_with_an_unbounded_range`, `mint_fails_while_paused`, `mint_fails_without_settings`, `mint_fails_after_resolution`, `redeem_fails_minting_after_resolution_to_pay_out` |
| I4 | **Complete-set burns.** Before settlement, burning `k` sets releases at most `k·unit`, at any time, without Settings and regardless of `paused`. | `burn_complete_sets_before_close`, `burn_complete_sets_without_a_settings_reference`, `burn_fails_taking_more_than_a_unit_per_set` |
| I5 | **Redemption bounded by worth less fee.** After settlement, shares only burn, and a market's collateral decreases by at most `payout − fee` (§5.1): the fee is charged on `YesWins` and `NoWins` payouts, and `Invalid` refunds pay exactly half a unit per share. Settings is not read. | `redeem_winners_minus_fee`, `redeem_needs_no_settings_reference`, `redeem_fails_skipping_the_fee`, `losers_burn_for_nothing`, `losers_cannot_take_collateral`, `invalid_refunds_half_a_unit_per_share`, `invalid_refunds_cannot_exceed_half_a_unit`, `prop_redeem_never_overpays`, `prop_total_payout_bounded_by_deposit` |
| I6 | **Timeout is `Invalid`, strictly after the deadline.** An unresolved market settles as `Invalid`, without fee, exactly for transactions whose range starts after `resolve_deadline`. | `timeout_refunds_after_the_deadline`, `a_complete_set_refunds_one_unit_after_a_timeout`, `timeout_fails_when_the_range_starts_before_the_deadline` |
| I7 | **Per-market accounting.** Each listed market is accounted for on its own vaults, tagged by its id; every share minted or burned belongs to a listed market; no market is listed twice; each listed market's datum comes from its market NFT. | `two_markets_settle_independently`, `winners_of_one_market_cannot_drain_another`, `mint_fails_listing_no_market`, `mint_fails_listing_a_market_twice`, `mint_fails_for_an_unlisted_market`, `mint_fails_with_a_foreign_token_name`, `mint_fails_without_the_market_reference` |
| I8 | **Clean vaults.** Every vault output of a listed market is at the canonical vault address, carries no reference script, and holds only lovelace and the collateral asset. | `mint_fails_into_a_franken_vault`, `mint_fails_into_a_vault_with_dust` (reference script: no test) |
| I9 | **Vault ada in token markets.** In a market whose collateral is not lovelace, vault lovelace never decreases through a settlement; it leaves only through a sweep. | `usdm_market_mints_and_redeems`, `usdm_vault_ada_cannot_leave_through_settlement` |
| I10 | **Vaults move only under the policy.** Only a UTxO with an inline datum is spent as a vault; with `Release`, it requires the policy to run with its market listed. | `vault_releases_when_its_market_is_settled`, `vault_refuses_release_when_its_market_is_not_listed`, `vault_refuses_release_without_the_policy`, `a_vault_with_a_hashed_datum_is_not_a_vault` |
| I11 | **Sweep.** A vault is swept only by a transaction that starts after `claim_deadline`, mints and burns no shares, and pays the market's own `treasury`, under `SweepOf { market }`, at least the collateral (and for token markets the lovelace) of all spent vaults of that market. Settings is not read. | `sweep_after_the_claim_deadline`, `sweep_pays_the_market_treasury_even_without_settings`, `sweep_fails_before_the_claim_deadline`, `sweep_fails_paying_the_treasury_short`, `sweep_fails_alongside_a_settlement` |
| I12 | **Share names.** YES and NO names of a market are distinct and map back to the market; no other name is recognised as a share. | `share_names_are_distinct_and_round_trip`, `market_of_share_rejects_foreign_names`, `strictly_ascending_rejects_duplicates` |
| I13 | **Solvency.** Let `C` be the collateral in UTxOs at payment credential `Script(shares_policy)` with inline datum `VaultDatum { m }`, and `Y`, `N` the YES and NO shares of `m` in existence. Until `m`'s vaults are swept: while `m` is unsettled, `Y = N` and `C >= Y·unit`; once its outcome `o` is known (resolution, or `Invalid` after the deadline), `C >= Y·unit` for `YesWins`, `C >= N·unit` for `NoWins`, `C >= (Y + N)·unit / 2` for `Invalid`. Follows from I1–I5, I7, I10 and I11. | `prop_mint_needs_full_collateral`, `prop_redeem_never_overpays`, `prop_total_payout_bounded_by_deposit`, `winners_of_one_market_cannot_drain_another` |
| I14 | **Composability.** The policy asserts only about its own mint, the vault inputs and outputs of the listed markets, their market reference inputs, the Settings reference input (minting only) and the validity range. The vault validator asserts only about the policy's redeemer (`Release`), or the vault inputs of its market, the market reference input, the tagged treasury payment, the policy's mint and the validity range (`Sweep`). Neither asserts the number of inputs or outputs, or unrelated value. | by construction; `opposite_bids_match_by_minting_a_complete_set` (the policy composed with two order fills) |

## 8. Threat model

Attacker goals as in [`market.md`](market.md) §7: steal, block others, halt,
block use, slow down.

| Attack | Goal | Mitigation | Tests |
|---|---|---|---|
| Position fabrication: mint a lone YES (or NO), an unbalanced pair, or any share after the outcome is known, then redeem it. | steal | Complete sets only while unsettled (I1); no minting after settlement (I3). | `mint_fails_for_yes_only`, `mint_fails_unbalanced`, `mint_fails_after_resolution`, `redeem_fails_minting_after_resolution_to_pay_out` |
| Under-collateralised mint. | steal | `delta >= k·unit` (I2). | `mint_fails_undercollateralised`, `prop_mint_needs_full_collateral` |
| Over-redemption: take more than the burned shares are worth, skip the fee, take more than half a unit per refunded share, or take collateral for losing shares. | steal | `delta >= −(payout − fee)` (I5); complete-set burns release at most one unit each (I4). | `redeem_fails_skipping_the_fee`, `invalid_refunds_cannot_exceed_half_a_unit`, `losers_cannot_take_collateral`, `burn_fails_taking_more_than_a_unit_per_set`, `prop_redeem_never_overpays` |
| Smuggle a UTxO with a hashed datum through settlement as a vault, so that its value escapes the accounting. | steal | The vault validator requires an inline datum (I10). | `a_vault_with_a_hashed_datum_is_not_a_vault` |
| Cross-market draining (double satisfaction across markets): pay one market's winners from another market's vaults; list a market twice so one vault counts twice; mint shares of an unlisted market. | steal | Accounting per listed market on its own tagged vaults; strictly ascending list; every minted token belongs to a listed market (I7); a vault releases only if its market is listed (I10). | `winners_of_one_market_cannot_drain_another`, `mint_fails_listing_a_market_twice`, `mint_fails_for_an_unlisted_market`, `vault_refuses_release_when_its_market_is_not_listed` |
| Spend a vault without the policy running. | steal | `Release` requires the policy's redeemer listing the vault's market (I10). | `vault_refuses_release_without_the_policy` |
| Forged market terms: present a UTxO that looks like the market with a larger `unit` or a favourable outcome. | steal | Terms come only from the reference input holding the market NFT ([`market.md`](market.md) §5.3). | `mint_fails_without_the_market_reference` |
| Foreign tokens under the share policy. | steal, block use | Every token minted under the policy must be a share of a listed market (G3). | `mint_fails_with_a_foreign_token_name` |
| Wrong end of the validity window: mint with a range that reaches past `close_time` or is unbounded; refund as `Invalid` with a range that only reaches past `resolve_deadline`; sweep with a range that only reaches past `claim_deadline`. | steal | Minting reads the upper bound; timeout and sweep read the lower bound, strictly after the deadline (I3, I6, I11). | `mint_fails_after_close`, `mint_fails_with_an_unbounded_range`, `timeout_fails_when_the_range_starts_before_the_deadline`, `sweep_fails_before_the_claim_deadline` |
| Resolution/refund race: refund at half a unit while the resolver can still resolve. | steal | Timeout needs `lower > resolve_deadline`; resolution needs `upper <= resolve_deadline` ([`market.md`](market.md) I11). The windows are disjoint. | `timeout_fails_when_the_range_starts_before_the_deadline`, `resolve_fails_after_the_deadline` |
| Franken vault: park collateral at a vault address carrying the attacker's stake credential, to collect its staking rewards. | steal | Vault outputs of listed markets must be canonical (I8). | `mint_fails_into_a_franken_vault` |
| Token dust or a reference script in a vault, making every later spend of it larger. | block use | Vault outputs hold only lovelace and collateral, with no reference script (I8). | `mint_fails_into_a_vault_with_dust` |
| Take the min-UTxO ada of token-market vaults as part of a payout. | steal | Vault lovelace never decreases in token markets (I9). | `usdm_vault_ada_cannot_leave_through_settlement` |
| Double satisfaction of a sweep: one treasury output counted for two markets' sweeps, or for fewer vaults than spent. | steal (from the treasury) | The receipt is tagged `SweepOf { market }`, and each vault checks the total over all spent vaults of its market (I11). | `sweep_after_the_claim_deadline`, `sweep_fails_paying_the_treasury_short` |
| Sweep in the same transaction as a settlement, so that collateral is both paid out and swept. | steal | A sweep transaction mints and burns no shares; `Release` needs the policy to run, so it cannot share a transaction with `Sweep` (I11). | `sweep_fails_alongside_a_settlement` |
| Settings tampering by the operator: raise the fee of live markets, redirect their sweeps, pause to trap holders, or close Settings. | steal, halt | The fee and the treasury come from the market datum (fixed at creation). Burns, redemptions, refunds and sweeps never read Settings. Pause and Settings gate only minting. | `redeem_needs_no_settings_reference`, `burn_complete_sets_without_a_settings_reference`, `sweep_pays_the_market_treasury_even_without_settings`, `mint_fails_while_paused` |
| The resolver never acts. | halt | Unresolved past `resolve_deadline` settles as `Invalid` (I6). | `timeout_refunds_after_the_deadline` |
| Contention: everyone spends the same collateral UTxO. | slow down, block others | Collateral is sharded over any number of vaults; a mint may create new vaults without spending any (I2). | `mint_into_several_vault_shards`, `mint_complete_sets` |

## 9. Assumptions and known limits

- **The fee applies to winning payouts only.** Under `YesWins` or `NoWins`,
  redemptions (including complete sets burned after resolution) pay their
  worth less `floor(payout · fee_bps / 10000)`. `Invalid` refunds, resolved or
  timed out, pay exactly half a unit per share. Before settlement a complete
  set burns for a full unit.
- **Fee rounding.** The fee is rounded down, once per market per transaction.
  Splitting a redemption over several transactions can lower the total fee by
  less than one base unit per transaction, and when `unit · fee_bps` is small
  the fee of a small redemption can round to zero.
- **Vault ada in token markets.** A token-collateral vault needs ada for its
  minimum UTxO value. Whoever creates or tops up a vault supplies it, and it
  never comes back through settlement: it is swept to the market's treasury
  after `claim_deadline`.
- **Surplus collateral.** Collateral deposited beyond what the rule requires
  (for example to meet the minimum UTxO value of an ada vault), and fees
  retained in the vaults, cannot be released by any settlement. They go to the
  market's treasury with the sweep.
- **Redemption after `claim_deadline`.** Settlements do not read
  `claim_deadline`. A vault that has not been swept can still be released by a
  redemption after it; sweepers and late redeemers may race for the same
  vault.
- **Settings is needed only to mint.** If the Settings UTxO is closed for
  good, no share can be minted; burns, redemptions, refunds and sweeps keep
  working. A sweep pays the treasury recorded in the market at creation, even
  if Settings has since named another one.
- **Moving collateral between vaults needs a share mint or burn** in the same
  transaction (§6.5), because the policy only runs then.
- **Vaults are recognised by inline datum.** A UTxO at the vault address
  without a datum, or with a datum hash, is not a vault and can never be
  spent; whatever is sent there that way is locked for good. Settlements never
  create such UTxOs.
- **Vault contention.** Any valid settlement may spend any vault of a listed
  market, so two users can race for the same vault UTxO; the loser rebuilds
  with other vaults.
- **The market must be a reference input.** Redemption needs the resolved
  market UTxO as a reference input, so it happens in a transaction after the
  one that resolves the market.
- **No minimum amounts.** Mints, burns and redemptions of a single share are
  valid.
