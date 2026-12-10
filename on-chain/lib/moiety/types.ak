//// Shared types for the Moiety protocol.
////
//// Moiety is a conditional-token settlement layer for binary prediction
//// markets, plus a batcherless order book and an optimistic resolver. Every
//// type that crosses a validator boundary lives here so the on-chain and
//// off-chain sides bind to one definition through the blueprint.

use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// 28-byte market identifier: `blake2b_224(cbor(seed_output_reference))`.
/// It is the asset name of the market's NFT and the suffix of its share
/// token names.
pub type MarketId =
  ByteArray

/// An asset class. Lovelace is `AssetClass { policy: "", name: "" }`.
pub type AssetClass {
  policy: PolicyId,
  name: AssetName,
}

/// One of the two halves of a complete set.
pub type Side {
  Yes
  No
}

/// How a market ended. `Invalid` refunds every outstanding share at half a
/// unit, so a complete set is still worth exactly one unit.
pub type Outcome {
  YesWins
  NoWins
  Invalid
}

/// State of a market, held inline at the market script address next to the
/// market NFT. Every field except `outcome` is fixed at creation.
pub type MarketDatum {
  /// `blake2b_256` of the canonical question document (stored off-chain).
  /// It pins the wording and the resolution source: the terms cannot change
  /// after shares exist.
  question: ByteArray,
  /// The asset that backs shares.
  collateral: AssetClass,
  /// Collateral base units paid per winning share. Even, so an `Invalid`
  /// refund of half a unit per share is exact.
  unit: Int,
  /// POSIX ms. Complete sets can be minted only while the transaction's
  /// validity range ends at or before this instant.
  close_time: Int,
  /// POSIX ms. The resolver may act only inside `[close_time, resolve_deadline]`.
  /// A market still unresolved after this instant is `Invalid`.
  resolve_deadline: Int,
  /// POSIX ms. After this instant unclaimed collateral and accrued fees can
  /// be swept to the treasury.
  claim_deadline: Int,
  /// Who declares the outcome: a key, a multisig, a DAO, a smart wallet or
  /// the Moiety optimistic resolver (pluggable authorization).
  resolver: Credential,
  /// Fee on winning payouts in basis points. Like every field below, it is
  /// copied from Settings at creation, so a later Settings change can never
  /// reach into a live market.
  fee_bps: Int,
  /// Receives sweeps and forfeited bonds of this market.
  treasury: Address,
  /// The exact bond (lovelace) for an assertion and for a dispute.
  bond: Int,
  /// POSIX ms an undisputed assertion waits before it can finalize.
  liveness: Int,
  /// POSIX ms reserved after liveness for a disputed assertion's court.
  court_window: Int,
  /// `None` while open; set once, by the resolver.
  outcome: Option<Outcome>,
}

/// Market validator: minting redeemer for the market NFT.
pub type MarketMint {
  /// Create one market. `seed` must be spent; the NFT name is derived from it.
  CreateMarket { seed: OutputReference, output_index: Int }
}

/// Market validator: spending redeemer for the market UTxO.
pub type MarketSpend {
  /// Record the outcome. `output_index` points at the continuation.
  Resolve { outcome: Outcome, output_index: Int }
}

/// Datum of a collateral vault UTxO. Collateral for a market is sharded over
/// any number of vault UTxOs, so concurrent minters never contend.
pub type VaultDatum {
  market: MarketId,
}

/// Shares validator: minting redeemer. Lists, strictly ascending, every
/// market whose shares are minted or burned or whose vaults are spent.
pub type SharesMint {
  Settle { markets: List<MarketId> }
}

/// Shares validator: spending redeemer for a vault UTxO.
pub type VaultSpend {
  /// Collateral moves under the minting policy's per-market accounting.
  Release
  /// After the market's claim deadline, send the vault to the treasury.
  Sweep
}

/// Direction of a resting order.
pub type OrderKind {
  /// The maker buys shares, paying collateral.
  Bid
  /// The maker sells shares, receiving collateral.
  Ask
}

/// A resting limit order on the batcherless book. The order UTxO holds the
/// maker's offer and accumulates the proceeds of every fill.
pub type OrderDatum {
  /// Authorizes `Cancel` (key signature or a withdraw-0 script).
  owner: Credential,
  market: MarketId,
  side: Side,
  kind: OrderKind,
  /// The collateral asset prices are quoted in (must match the market's).
  collateral: AssetClass,
  /// Collateral base units per share. The maker never gets a worse price.
  price: Int,
  /// POSIX ms. Fills need a validity range ending at or before this instant.
  expires: Int,
  /// The order input this UTxO continues; `None` when first placed. Every
  /// fill names its own input here, so one output can never settle two
  /// orders (double-satisfaction guard).
  previous: Option<OutputReference>,
}

/// Book validator: spending redeemer.
pub type OrderSpend {
  /// Anyone fills the order at its price or better.
  Fill
  /// The owner takes everything back.
  Cancel
}

/// Settings stored in the contracts-library Settings UTxO (`settings_typed`
/// requires a single-field constructor).
pub type ProtocolSettings {
  params: ProtocolParams,
}

pub type ProtocolParams {
  /// Blocks new markets and new shares. Never blocks exits or resolution:
  /// burns, redemptions, refunds, fills, cancels, assertions, disputes and
  /// sweeps never read Settings.
  paused: Bool,
  /// Fee on winning payouts, in basis points of the payout, at most
  /// `max_fee_bps`. Snapshotted into each new market; retained in the vaults
  /// and swept to the treasury after the claim deadline.
  fee_bps: Int,
  /// Lovelace paid to the treasury for every new market.
  creation_fee: Int,
  /// Where creation fees go; snapshotted into each market for its sweeps and
  /// forfeited bonds.
  treasury: Address,
  /// The exact bond (lovelace) of an assertion and of a dispute.
  bond: Int,
  /// POSIX ms an undisputed assertion must wait before it finalizes.
  liveness: Int,
  /// POSIX ms reserved after liveness for a dispute's court: at least the
  /// DAO's draft, voting and tally lengths together, plus the market's
  /// liveness to apply the ruling, so a claim stays disputable for its whole
  /// liveness window.
  court_window: Int,
  /// Shortest allowed gap between a market's resolve and claim deadlines.
  min_claim_window: Int,
}

/// Tag carried by every payment to the treasury, so one output can never be
/// counted for two obligations.
pub type TreasuryTag {
  CreationFee { market: MarketId }
  SweepOf { market: MarketId }
  ForfeitOf { assertion: ByteArray }
}

/// State of an optimistic assertion about one market's outcome.
pub type AssertionDatum {
  market: MarketId,
  outcome: Outcome,
  /// Receives the bonds if the assertion stands.
  proposer: Address,
  /// Bond posted by the proposer, in lovelace: the market's bond.
  bond: Int,
  /// POSIX ms, the upper bound of the asserting transaction.
  asserted_at: Int,
  /// POSIX ms, `asserted_at + liveness` with the market's liveness. Disputes
  /// are accepted until this instant.
  liveness_end: Int,
  status: AssertionStatus,
}

pub type AssertionStatus {
  Pending
  /// Challenged: the court (a DAO poll opened in the disputing transaction)
  /// decides.
  Disputed {
    disputer: Address,
    /// POSIX ms, the upper bound of the disputing transaction, which is also
    /// the poll's start time.
    disputed_at: Int,
    /// Asset name of the DAO proposal NFT acting as the court.
    court: AssetName,
  }
}

/// Resolver: minting redeemer for assertion NFTs.
pub type ResolverMint {
  Assert { seed: OutputReference, output_index: Int }
  Retire
}

/// Resolver: spending redeemer for an assertion UTxO.
pub type AssertionSpend {
  /// Challenge a pending assertion before its liveness window ends, by
  /// matching the market's bond and opening the court in the same
  /// transaction: a contracts-library DAO poll named `proposal`.
  Dispute { proposal: AssetName, output_index: Int }
  /// Pending and past liveness: the assertion stands and resolves the market.
  Finalize
  /// The court's poll closed with a winner, which left a court receipt: the
  /// ruling resolves the market.
  Rule
  /// The market was settled another way (or the window closed): return or
  /// forfeit bonds without touching the market.
  Withdraw
  /// Spend a plain ada UTxO at the resolver address to create a court seat:
  /// a DAO stake position owned by the resolver, named after this UTxO.
  OpenSeat
}

/// Court effect scripts are distinct per ruling so a poll's winner names it.
pub type Ruling =
  Outcome

/// Script hashes of the three court effects, indexed by ruling.
pub type CourtEffects {
  yes_wins: ScriptHash,
  no_wins: ScriptHash,
  invalid: ScriptHash,
}
