# Book: Specification

> Contract: `book` (`on-chain/validators/book.ak`; logic in
> `on-chain/lib/moiety/book.ak`, helpers in `utils.ak`). Conventions are in
> [`README.md`](README.md) §5. Markets and shares are specified in
> [`market.md`](market.md) and [`shares.md`](shares.md).

## 1. Purpose

The book holds resting limit orders for shares. An **order** UTxO holds what
its maker offers (collateral for a bid, shares for an ask) and accumulates
what the maker receives. Anyone may **fill** an order, partially or wholly,
by recreating it at the same address with the same terms and moving shares
and collateral at the order's price or better for the maker. There is no
batcher and no operator. The maker **cancels** to take everything back.

The book reads an order's market for two things: a fill needs the market
unresolved, with a validity range ending by its `resolve_deadline`, and the
order must quote its prices in the market's collateral. It knows nothing
about minting or Settings, and the
shares policy knows nothing about orders. Trades that need a mint or a burn
(for example matching a YES bid with a NO bid) are built by putting ordinary
fills and a shares settlement in the same transaction (§5.4).

The validator has one handler, **spend**.

## 2. Parameters

| Parameter | Type | Meaning |
|---|---|---|
| `market_policy` | `PolicyId` | Policy id of the market NFTs; a fill reads the order's market from the reference inputs under it. |
| `shares_policy` | `PolicyId` | Policy id of the shares the orders trade. |

Orders sit at any address whose payment credential is `Script(book_hash)`.
The stake credential is the maker's choice at placement and is kept by every
fill.

## 3. Order UTxO

- **Address:** payment credential `Script(book_hash)`, any stake credential.
- **Value:** what the maker offers and has received, plus ada.
- **Datum:** `OrderDatum`. Fills require the continuation's datum to be
  inline.

`OrderDatum` (constructor 0):

| Field | Type | Meaning |
|---|---|---|
| `owner` | `Credential` | Authorizes `Cancel`: a key signature, or a withdrawal of a script credential (README §3.2). |
| `market` | `MarketId` | The market whose share is traded; a fill needs this market's UTxO as a reference input. |
| `side` | `Side` | `Yes` or `No`: the share traded is `(shares_policy, share_name(side, market))` ([`shares.md`](shares.md) §3). |
| `kind` | `OrderKind` | `Bid`: the maker buys shares, paying collateral. `Ask`: the maker sells shares, receiving collateral. |
| `collateral` | `AssetClass` | The asset prices are quoted in. Fills require it to equal the market's `collateral`. |
| `price` | `Int` | Collateral base units per share. Fills require `price > 0`. |
| `expires` | `Int` (ms) | Fills require a validity range that ends by this instant. |
| `previous` | `Option<OutputReference>` | The order input this UTxO continues, set by each fill. Unconstrained at placement (`None` by convention). |

Definitions used below, for an order input spent with `Fill`:

- `share = (shares_policy, share_name(datum.side, datum.market))`;
  `c = datum.collateral`.
- `terms` is the market datum of `datum.market`, read from the reference
  inputs with `find_market` ([`market.md`](market.md) §5.3); a fill fails if
  it is absent.
- `before` is the value of the spent order input; `after` is the value of its
  continuation.
- `shares_in = after[share] − before[share]`;
  `collateral_in = after[c] − before[c]` (for lovelace collateral, `c` is
  lovelace).
- `rest(v)` is `v` with every unit of `share`, every unit of `c`, and all
  lovelace removed.

## 4. Redeemers and state machine

| Redeemer (`OrderSpend`) | Action |
|---|---|
| `Fill` (0) | Anyone fills the order at its price or better for the maker, while its market is unresolved. |
| `Cancel` (1) | The owner takes everything back. |

```
Place    ⊥ ──────────────────────────────────────────────► Resting(terms, previous = p)
             (no script runs)

Fill     Resting(terms, previous = _), input r ──────────► Resting(terms, previous = Some(r))
             same address, price respected, ends by expires,
             market unresolved, ends by its resolve_deadline

Cancel   Resting ────────────────────────────────────────► ⊥
             owner authorizes
```

`terms` here are all datum fields except `previous`; a fill never changes
them. Once the market is resolved, or its `resolve_deadline` has passed, an
order can only be cancelled.

## 5. Transactions

### 5.1 Place an order

No script runs, so nothing is checked on-chain. A usable order is an output at
a `Script(book_hash)` address with an inline `OrderDatum` naming an existing
market, quoted in that market's collateral, with `price > 0`, holding the
offered asset (collateral for a bid, the
share for an ask) and enough ada for its minimum UTxO value. An output there
without a datum can never be spent, not even by its owner.

### 5.2 Fill

**Scripts executed:** `book` spend handler, redeemer `Fill`, once per order
filled. Any other scripts the transaction needs (for example the shares
policy) run as usual.

| | |
|---|---|
| **Inputs** | The order UTxO. Any others (the taker's funds, other orders, vaults). |
| **Reference inputs** | The market UTxO of `datum.market`. |
| **Mint** | None required. |
| **Outputs** | The **continuation**: the only output of the whole transaction whose datum is inline and equal to the spent datum with `previous := Some(<the spent order's output reference>)`. It is at the same address as the spent order (payment and stake credential), carries no reference script, and has `rest(after) = rest(before)`; if `c` is not lovelace, its lovelace is at least the spent order's. Its share and collateral amounts follow the table below. |
| **Withdrawals** | None required. |
| **Signatories** | None required. Anyone may fill. |
| **Validity range** | Ends by `expires` and by `terms.resolve_deadline`. |
| **Constraints** | `price > 0`; `terms.outcome = None`; `datum.collateral = terms.collateral`. |

| `kind` | Share movement | Collateral movement |
|---|---|---|
| `Bid` | `shares_in > 0` (the maker receives shares) | `collateral_in <= 0` and `−collateral_in <= shares_in · price` (the maker pays at most `price` per share) |
| `Ask` | `shares_in < 0` (the maker gives shares) | `collateral_in >= −shares_in · price` (the maker receives at least `price` per share) |

Partial and complete fills are the same action: a complete fill simply leaves
no offered asset in the continuation. The proceeds stay in the order UTxO
until the owner cancels. Fills remain possible after `close_time`, until the
market is resolved or its `resolve_deadline` is reached.

### 5.3 Cancel

**Scripts executed:** `book` spend handler, redeemer `Cancel`; and, when
`owner` is `Script(h)`, `h`'s withdraw handler.

| | |
|---|---|
| **Inputs** | The order UTxO. |
| **Reference inputs** | None read. |
| **Mint** | None required. |
| **Outputs** | None required: the order's value may go anywhere. |
| **Withdrawals** | If `owner = Script(h)`: an entry keyed by `Script(h)` (withdraw-0). |
| **Signatories** | If `owner = VerificationKey(h)`: `h` among `extra_signatories`. |
| **Validity range** | Any. |
| **Constraints** | None. The market is not read. |

### 5.4 Mint-match: two opposite bids and a complete set

A YES bid at price `p` and a NO bid at price `q` on the same market `m`, both
quoted in `m`'s collateral, are matched by minting `k` complete sets: each bid
receives `k` shares of its side and pays at most `k·p` (resp. `k·q`), and the
vaults of `m` receive `k·unit`. When `p + q > unit` the matcher keeps up to
`k·(p + q − unit)`; when `p + q < unit` the matcher pays the difference
itself, since the ledger's balance rule makes the transaction fund the vault
deposit. Neither validator refers to the other: each maker trades at its own
price, and the shares policy sees an ordinary mint.

**Scripts executed:** `book` spend handler (`Fill`) for each bid; `shares`
mint handler (`Settle { markets }` with `m` listed).

| | |
|---|---|
| **Inputs** | The YES bid and the NO bid. Any funding inputs. |
| **Reference inputs** | The market UTxO of `m` (read by both validators); the Settings UTxO (minting reads it). |
| **Mint** | `+k` YES and `+k` NO of `m`. |
| **Outputs** | The YES bid's continuation with `+k` YES and at most `k·p` less collateral; the NO bid's continuation with `+k` NO and at most `k·q` less collateral; vault outputs of `m` adding at least `k·unit` collateral; the remainder anywhere. |
| **Withdrawals** | None required. |
| **Signatories** | None required. |
| **Validity range** | Ends by both orders' `expires` and by `m`'s `close_time` (minting). |
| **Constraints** | Those of §5.2 for each bid and of [`shares.md`](shares.md) §6.1. |

The mirror image, two asks on opposite sides whose prices add up to at most
one unit, composes the same way with a complete-set burn
([`shares.md`](shares.md) §6.2) while the market is unresolved and before its
`resolve_deadline`: the matcher pays each ask its price, burns the sets it
receives, and the vaults release at most one unit per set. Any number of
fills, of any orders, can likewise share one transaction, each checked against
its own continuation.

## 6. Invariants

| # | Invariant | Tests |
|---|---|---|
| I1 | **Price.** A filled bid pays at most `price` per share received; a filled ask receives at least `price` per share given. Better prices for the maker are accepted. | `ask_fills_partially_at_its_price`, `ask_fills_completely_and_keeps_the_proceeds`, `ask_fails_when_underpaid`, `bid_fills_partially_at_its_price`, `bid_fills_at_a_better_price_for_the_maker`, `bid_fails_paying_above_its_price`, `prop_ask_never_sells_below_its_price`, `prop_bid_never_buys_above_its_price` |
| I2 | **Direction.** A fill of a bid gains the bid's own share and never gains collateral; a fill of an ask loses the ask's own share and gains collateral. | `bid_fails_receiving_the_wrong_side`, `ask_fails_handing_out_the_other_side` |
| I3 | **Nothing else moves.** Apart from the traded share, the collateral and ada, a fill leaves the order's value unchanged, adding nothing and removing nothing. In token-collateral orders, ada can only grow. | `fill_fails_taking_an_unrelated_token`, `ask_fails_handing_out_the_other_side`, `bid_in_usdm_keeps_its_ada_deposit`, `bid_in_usdm_fails_losing_its_ada_deposit` |
| I4 | **Continuation identity.** A fill produces exactly one continuation, recognised by its datum, which equals the spent datum except that `previous` names the spent input; it stays at the same address (stake credential included) and has no reference script. | `fill_fails_rewriting_the_price`, `fill_fails_hijacking_the_owner`, `fill_fails_moving_the_order_to_a_franken_address`, `fill_fails_without_a_continuation`, `two_identical_orders_cannot_share_one_continuation` (reference script: no test) |
| I5 | **Expiry.** Fills need a range ending by `expires`. | `fill_fails_after_expiry` |
| I6 | **Trading stops at settlement.** A fill needs the order's market as a reference input, unresolved, and a range ending by its `resolve_deadline`; between `close_time` and settlement, orders still trade. | `fill_fails_after_the_market_is_resolved`, `fill_fails_past_the_resolve_deadline`, `fill_fails_without_the_market_reference`, `fill_after_close_before_resolution_still_trades` |
| I7 | **Quoted in the market's collateral.** A fill needs the order's `collateral` to equal its market's `collateral`. | `fill_fails_for_an_order_quoting_another_collateral`, `bid_in_usdm_keeps_its_ada_deposit` |
| I8 | **Positive price.** An order with `price <= 0` can never be filled. | `a_zero_price_order_is_never_fillable` |
| I9 | **Cancel authorization.** Only the owner credential cancels: its key signature, or its script's withdrawal. Cancelling reads no market. | `owner_cancels`, `stranger_cannot_cancel`, `a_script_owner_cancels_through_its_withdrawal` |
| I10 | **Composition with the shares policy.** Opposite bids are matched by minting complete sets; the matcher keeps at most the spread, and the vaults receive a full unit per set. | `opposite_bids_match_by_minting_a_complete_set`, `a_matcher_may_subsidise_bids_below_one_unit`, `the_matcher_cannot_take_more_than_the_spread` |
| I11 | **Composability.** A fill asserts only about its own input, its one continuation (found by datum), its market's reference input and the validity range; a cancel only about the owner's authorization. Neither asserts the number of inputs or outputs, or unrelated value. | by construction; `opposite_bids_match_by_minting_a_complete_set` |

## 7. Threat model

Attacker goals as in [`market.md`](market.md) §7: steal, block others, halt,
block use, slow down. R-labels refer to the protocol's audit
([`resolver.md`](resolver.md) §12).

| Attack | Goal | Mitigation | Tests |
|---|---|---|---|
| Underpay an ask, or make a bid overpay. | steal | Price rules of §5.2 (I1). | `ask_fails_when_underpaid`, `bid_fails_paying_above_its_price`, `prop_ask_never_sells_below_its_price`, `prop_bid_never_buys_above_its_price` |
| Pay a bid with the other side's share, or take other assets out of an order. | steal | Only `share` counts as `shares_in`; everything else must be unchanged (I2, I3). | `bid_fails_receiving_the_wrong_side`, `ask_fails_handing_out_the_other_side`, `fill_fails_taking_an_unrelated_token` |
| Take the ada deposit of a token-collateral order. | steal | Ada never decreases when the collateral is not lovelace (I3). | `bid_in_usdm_fails_losing_its_ada_deposit` |
| Datum hijacking: change `price`, `owner`, `expires` or any other term in the continuation. | steal | The continuation's datum must equal the spent datum except `previous` (I4). | `fill_fails_rewriting_the_price`, `fill_fails_hijacking_the_owner` |
| Double satisfaction: one continuation output counted for two identical orders. | steal | The continuation must name its own input in `previous`, and output references are unique (I4). | `two_identical_orders_cannot_share_one_continuation` |
| Fill without recreating the order. | steal | Exactly one continuation is required (I4). | `fill_fails_without_a_continuation` |
| Franken address: move the order to an address carrying the attacker's stake credential. | steal | The continuation keeps the spent order's full address (I4). | `fill_fails_moving_the_order_to_a_franken_address` |
| Stale fills: fill after the maker's deadline, or against an earlier state of the order. | steal | `expires` is read from the upper bound (I5). An earlier state is a spent output, which the ledger refuses to spend again; each continuation names its predecessor in `previous`. | `fill_fails_after_expiry` |
| Stale fills after settlement: sell losing shares into a resting bid, or buy winning shares from a resting ask at its old price, once the outcome is recorded or the market has timed out. | steal | A fill needs the market unresolved and a range ending by its `resolve_deadline` (I6). | `fill_fails_after_the_market_is_resolved`, `fill_fails_past_the_resolve_deadline`, `fill_fails_without_the_market_reference` |
| R-06. Fills between a decided and a recorded outcome: once the event has happened, or the court has ruled, but before the market records it, a resting order can still be filled at its old price by whoever knows the result. | steal | Documented limit (§8): the book reads only the recorded outcome. Makers bound their exposure with `expires`, for example no later than the market's `close_time`. | `fill_after_close_before_resolution_still_trades`, `fill_fails_after_expiry` |
| Fill an order quoted in an asset other than its market's collateral, for example one worth far less per base unit. | steal | The order's `collateral` must equal the market's (I7). | `fill_fails_for_an_order_quoting_another_collateral` |
| Fill an order whose price is zero or negative for free. | steal | `price > 0` (I8). | `a_zero_price_order_is_never_fillable` |
| Token dust or a reference script added to an order by a taker, making its later spends larger. | block use | `rest` must be unchanged, so no token can be added; no reference script on the continuation (I3, I4). | `fill_fails_taking_an_unrelated_token` (same equality) |
| Cancel someone else's order. | steal | `is_authorized(owner, …)` (I9). | `stranger_cannot_cancel` |
| "One withdraw-0 satisfies every check": one withdrawal of a script owner authorizes cancelling all of that owner's orders in the transaction. | steal | The owner's script decides what it approves; the book accepts any authorizing withdrawal. | `a_script_owner_cancels_through_its_withdrawal` |
| A matcher keeps more than the spread of a mint-match. | steal | Each bid pays at most its price (I1) and the shares policy needs a full unit per set in the vaults ([`shares.md`](shares.md) I2). | `the_matcher_cannot_take_more_than_the_spread` |
| Trap an order: make it unfillable and uncancellable. | block use | Cancel reads nothing but the owner's authorization (I9). | `owner_cancels` |
| Contention on one order: repeated tiny fills force other takers to rebuild. | slow down, block others | Contention is per order only; each fill pays the maker its price. No minimum fill size is enforced. | by construction |
| Pausing the protocol to trap orders. | halt | The book reads no Settings; fills and cancels work regardless. | by construction |

## 8. Assumptions and known limits

- **Pricing is the maker's business.** The book checks that an order is
  quoted in the market's collateral, not that its `price` is sensible for the
  market's `unit`; a maker can misprice their own order.
- **Trading stops at settlement, not at close (R-06).** Orders stay fillable
  after `close_time`, until the market records its outcome or reaches its
  `resolve_deadline`. Between the moment the outcome is known (the event has
  happened, or the court has ruled) and the moment it is recorded, a resting
  order can be filled at its old price by whoever knows the result. Makers
  who want to stop earlier set `expires` accordingly, for example to the
  market's `close_time`.
- **No on-chain order discovery.** Orders carry no beacon tokens and are not
  indexed on-chain. They are found by querying UTxOs whose payment credential
  is `Script(book_hash)` and decoding their datums; makers' stake credentials
  spread them over several addresses.
- **Placement is not validated.** An order without a datum is locked for
  good. An order whose value does not match its datum, whose `price` is not
  positive, whose `market` does not exist, or whose `collateral` is not that
  market's, can only be cancelled.
- **Proceeds stay in the order** until the owner cancels; `Cancel` takes the
  whole UTxO at once.
- **Minimum UTxO value.** A continuation must still meet the ledger's minimum
  ada. In a lovelace-collateral bid, the last part of the lovelace therefore
  cannot be paid out by fills; the maker recovers it by cancelling.
- **No minimum fill and no fees.** Fills of a single share are valid, and the
  book charges nothing; a matcher's income is the spread it captures.
- **Script owners.** A withdrawal of the owner's script authorizes cancelling
  every order of that owner in the transaction. Any script whose withdraw
  handler approves some transaction (such as the Moiety resolver or a court
  ruling script) also authorizes cancelling orders that name it as owner in
  that transaction.
