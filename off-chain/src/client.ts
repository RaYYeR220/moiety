import {
  type BuiltTx,
  type IFetcher,
  type ISubmitter,
  message,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import {
  type Crossing,
  type OrderBook,
  type OrderRef,
  cancelOrderParts,
  crossings,
  fillOrderParts,
  getOrder,
  listOrders,
  matchBidsParts,
  orderBook,
  placeOrderParts,
} from "./book.js";
import { chainTime, DEFAULT_COINS_PER_UTXO_SIZE, paymentKeyHash } from "./chain.js";
import type { Credential, OrderKind, OutRef, Outcome, ProtocolParams, Side } from "./codec.js";
import {
  acceptPollParts,
  closePollParts,
  type DaoConfig,
  demoCourtToken,
  endVotingParts,
  fetchDaoSettings,
  findSeat,
  getPoll,
  launchDaoSettingsParts,
  listVotes,
  mintCourtTokenParts,
  openSeatParts,
  pollLength,
  planResolution,
  type PollRef,
  pollNameFor,
  pollWinner,
  publishResolutionScriptsParts,
  registerResolutionScriptsParts,
  seatDepositParts,
  seatSeedParts,
  seatSeeds,
  stakeParts,
  stakePositions,
  type StakeRef,
  tallyPollParts,
  votePollParts,
  withResolutionReferences,
  withSeat,
} from "./dao.js";
import {
  type AssertionRef,
  assertParts,
  type CourtStatus,
  courtStatus,
  disputeParts,
  finalizeParts,
  getAssertion,
  listAssertions,
  receiptFor,
  ruleParts,
  withdrawAssertionParts,
} from "./resolver.js";
import {
  type Deployment,
  deploymentScripts,
  planDeployment,
  publishReferenceScriptsParts,
  withReferenceScripts,
} from "./deployment.js";
import {
  createMarketParts,
  getMarket,
  listMarkets,
  marketIdFromSeed,
  type MarketRef,
  type MarketTerms,
  resolveMarketParts,
  settlementOutcome,
} from "./market.js";
import {
  applySettingsParts,
  fetchSettings,
  launchSettingsParts,
  proposeSettingsParts,
  type SettingsDeployment,
  type SettingsSnapshot,
} from "./settings.js";
import {
  burnSetsParts,
  listVaults,
  mintSetsParts,
  type Position,
  positions,
  redeemParts,
  redemptionFor,
  sweepParts,
  vaultTotal,
} from "./shares.js";

// A convenience client over the parts builders: it reads what each action
// needs from chain (markets, vaults, orders, Settings, the time), builds the
// parts, and returns the built, UNSIGNED transaction (`await built.sign()`,
// then `await built.submit()`), with the payer's wallet paying and taking the
// change. Browser-safe: give it any Mesh provider and wallet.

/** Reads chain state and submits. Every Mesh provider is both. */
export type MoietyProvider = IFetcher & ISubmitter;

export type MoietyInput = {
  provider: MoietyProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /** Pays, takes the change, and signs. Give it the same provider object. */
  wallet: TxWallet;
  deployment: Deployment;
  /** How long built transactions stay valid (ms); default 5 minutes. */
  ttlMs?: number;
  /**
   * Validity window of transactions whose upper bound is written on chain as
   * a time (assert, dispute): the liveness and the poll count from
   * it, so it is kept short. Default 90 s.
   */
  stampTtlMs?: number;
};

export const DEFAULT_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_STAMP_TTL_MS = 90 * 1000;

/** Pick a seed: the payer's largest lovelace-only UTxO. */
function pickSeed(utxos: readonly UTxO[]): UTxO {
  const plain = utxos.filter((u) => u.output.amount.every((a) => a.unit === "lovelace"));
  const pool = plain.length > 0 ? plain : utxos;
  const byLovelace = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const seed = [...pool].sort((a, b) => (byLovelace(b) > byLovelace(a) ? 1 : -1))[0];
  if (seed === undefined) throw new Error("The wallet has no UTxOs");
  return seed;
}

async function payerUtxos(builder: TxBuilder, wallet: TxWallet): Promise<{ address: string; utxos: UTxO[] }> {
  const payer = await builder.readPayer(wallet);
  return { address: payer.changeAddress, utxos: payer.utxos.map((u) => toMeshUtxo(u)) };
}

const networkIdOf = (network: NetworkInput): 0 | 1 => (networkConfig(network).networkId === 1 ? 1 : 0);

/**
 * Build the transaction that launches a Settings instance owned by the
 * wallet's key, holding `params`. Returns it with the planned deployment
 * (script hashes and addresses bound to the new Settings NFT).
 */
export async function buildLaunchSettings(p: {
  provider: MoietyProvider;
  network: NetworkInput;
  networkName: string;
  wallet: TxWallet;
  params: ProtocolParams;
  applyDelay?: number;
}): Promise<{ built: BuiltTx; settings: SettingsDeployment; deployment: Deployment }> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const [{ address, utxos }, chain] = await Promise.all([payerUtxos(builder, p.wallet), builder.chain()]);
  const networkId = networkIdOf(p.network);
  const { parts, settings } = launchSettingsParts({
    seed: pickSeed(utxos),
    authKeyHash: paymentKeyHash(address),
    applyDelay: p.applyDelay ?? 0,
    params: p.params,
    networkId,
    coinsPerUtxoSize: Number(chain.params.coinsPerUtxoSize) || DEFAULT_COINS_PER_UTXO_SIZE,
  });
  const built = await builder.build(parts, { payer: p.wallet });
  const deployment = planDeployment(settings, p.networkName, networkId);
  deployment.transactions.settings = built.txHash;
  return { built, settings, deployment };
}

/**
 * Build the transaction that publishes the deployment's validators as
 * reference scripts. Returns it with the deployment pointing at them.
 */
export async function buildPublishReferenceScripts(p: {
  provider: MoietyProvider;
  network: NetworkInput;
  wallet: TxWallet;
  deployment: Deployment;
}): Promise<{ built: BuiltTx; deployment: Deployment }> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const built = await builder.build(publishReferenceScriptsParts(p.deployment), { payer: p.wallet });
  const deployment = withReferenceScripts(p.deployment, built);
  deployment.deployedAt = new Date().toISOString();
  return { built, deployment };
}

type BuildInput = { provider: MoietyProvider; network: NetworkInput; wallet: TxWallet };

const withCourtTx = (d: Deployment, txHash: string): Deployment => ({
  ...d,
  transactions: { ...d.transactions, court: [...(d.transactions.court ?? []), txHash] },
});

/**
 * Plan the court (a DAO whose token is a demo court token minted only by the
 * wallet's key until `mintableUntil`) and the resolver on top of a deployed
 * Moiety, and build the transaction launching the DAO's Settings. Returns it
 * with the planned deployment.
 */
export async function buildCourtLaunch(
  p: BuildInput & { deployment: Deployment; config: DaoConfig; applyDelay?: number; tokenMintableUntil: number },
): Promise<{ built: BuiltTx; deployment: Deployment }> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const [{ address, utxos }, chain, settings] = await Promise.all([
    payerUtxos(builder, p.wallet),
    builder.chain(),
    fetchSettings(p.provider, p.deployment.settings, p.deployment.networkId),
  ]);
  // A dispute stays possible for a claim's whole liveness only if its poll
  // and a liveness to apply the ruling fit in the market's court window.
  const needed = pollLength(p.config.timings) + settings.params.liveness;
  if (settings.params.courtWindow < needed) {
    throw new Error(
      `Moiety's court_window (${settings.params.courtWindow} ms) is shorter than a poll plus a liveness (${needed} ms): ` +
        "raise it or shorten the DAO phases",
    );
  }
  const key = paymentKeyHash(address);
  const seed = pickSeed(utxos);
  const lockSlot = builder.slotAt(p.tokenMintableUntil);
  const token = demoCourtToken({ adminKeyHash: key, lockSlot, mintableUntil: builder.timeAt(lockSlot) });
  const planned = planResolution(p.deployment, {
    daoSettings: {
      seedUtxo: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      authKeyHash: key,
      applyDelay: p.applyDelay ?? 0,
    },
    token,
    config: p.config,
  });
  const built = await builder.build(
    launchDaoSettingsParts({
      deployment: planned,
      seed,
      coinsPerUtxoSize: Number(chain.params.coinsPerUtxoSize) || DEFAULT_COINS_PER_UTXO_SIZE,
    }),
    { payer: p.wallet },
  );
  return { built, deployment: withCourtTx(planned, built.txHash) };
}

/**
 * Build the next transaction publishing court/resolver reference scripts, or
 * null when all are published. Submit it and call again with the deployment
 * it returns.
 */
export async function buildResolutionPublish(
  p: BuildInput & { deployment: Deployment },
): Promise<{ built: BuiltTx; deployment: Deployment } | null> {
  const [batch] = publishResolutionScriptsParts(p.deployment);
  if (!batch) return null;
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const built = await builder.build(batch, { payer: p.wallet });
  return { built, deployment: withCourtTx(withResolutionReferences(p.deployment, built), built.txHash) };
}

/** Build the transaction registering the resolver's and the courts' stake credentials. */
export async function buildResolutionRegistration(
  p: BuildInput & { deployment: Deployment },
): Promise<{ built: BuiltTx; deployment: Deployment }> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const built = await builder.build(registerResolutionScriptsParts(p.deployment), { payer: p.wallet });
  return { built, deployment: withCourtTx(p.deployment, built.txHash) };
}

/**
 * Build the transaction seeding a court seat: a plain ada UTxO at the
 * resolver's address, which only `buildSeatOpening` can spend.
 */
export async function buildSeatSeed(p: BuildInput & { deployment: Deployment; lovelace?: bigint }): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  return builder.build(seatSeedParts(p.deployment, p.lovelace), { payer: p.wallet });
}

/**
 * Build the transaction opening the court seat from a seed (default: any
 * plain ada UTxO at the resolver's address) with `amount` of the wallet's
 * court tokens. Returns it with the deployment recording the seat, to persist
 * once it is on chain.
 */
export async function buildSeatOpening(
  p: BuildInput & { deployment: Deployment; amount: bigint; seed?: UTxO },
): Promise<{ built: BuiltTx; deployment: Deployment }> {
  if (p.deployment.dao?.seat) throw new Error("This deployment already has a court seat");
  const seed = p.seed ?? (await seatSeeds(p.provider, p.deployment))[0];
  if (!seed) throw new Error("No seat seed at the resolver's address: build one with buildSeatSeed first");
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const built = await builder.build(openSeatParts({ deployment: p.deployment, seed, amount: p.amount }), { payer: p.wallet });
  return { built, deployment: withCourtTx(withSeat(p.deployment, seed, built), built.txHash) };
}

/** Build the transaction minting demo court tokens to `recipients` (the wallet must be the token's admin). */
export async function buildCourtTokenMint(
  p: BuildInput & { deployment: Deployment; recipients: { address: string; quantity: bigint }[] },
): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: p.network, provider: p.provider });
  const now = await chainTime(p.provider);
  return builder.build(
    mintCourtTokenParts({ deployment: p.deployment, recipients: p.recipients, validUntil: now + DEFAULT_TTL_MS }),
    { payer: p.wallet },
  );
}

export class Moiety {
  readonly deployment: Deployment;
  readonly provider: MoietyProvider;
  readonly wallet: TxWallet;
  readonly builder: TxBuilder;
  readonly ttlMs: number;
  readonly stampTtlMs: number;
  private coinsPerUtxo?: number;

  constructor(input: MoietyInput) {
    this.deployment = input.deployment;
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
    this.stampTtlMs = input.stampTtlMs ?? DEFAULT_STAMP_TTL_MS;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    if (this.builder.network.networkId !== this.deployment.networkId) {
      throw new Error(`The deployment is for network id ${this.deployment.networkId}`);
    }
    // Fails early when the bundled blueprint no longer matches the deployment.
    deploymentScripts(this.deployment);
  }

  // ------------------------------------------------------------ reads

  /** The chain's current time (latest block, POSIX ms). */
  now(): Promise<number> {
    return chainTime(this.provider);
  }

  /** The protocol's `coinsPerUtxoSize`, read once. */
  async coinsPerUtxoSize(): Promise<number> {
    if (this.coinsPerUtxo === undefined) {
      const { params } = await this.builder.chain();
      this.coinsPerUtxo = Number(params.coinsPerUtxoSize) || DEFAULT_COINS_PER_UTXO_SIZE;
    }
    return this.coinsPerUtxo;
  }

  /** The Settings UTxO, decoded. */
  settings(): Promise<SettingsSnapshot> {
    return fetchSettings(this.provider, this.deployment.settings, this.deployment.networkId);
  }

  markets(): Promise<MarketRef[]> {
    return listMarkets(this.provider, this.deployment);
  }

  /** A market by id; throws when there is none. */
  async market(id: string): Promise<MarketRef> {
    const market = await getMarket(this.provider, this.deployment, id);
    if (market === null) throw new Error(`No market ${id}`);
    return market;
  }

  async orderBook(market: string, side?: Side): Promise<OrderBook> {
    return orderBook(this.provider, this.deployment, market, side);
  }

  orders(): Promise<OrderRef[]> {
    return listOrders(this.provider, this.deployment);
  }

  /** The mint-matches the books offer now: one per open market (see `crossings`). */
  async crossings(): Promise<Crossing[]> {
    const [markets, orders, now] = await Promise.all([this.markets(), this.orders(), this.now()]);
    return crossings(markets, orders, now);
  }

  /** An order by out ref; throws when it is not (or no longer) on the book. */
  async order(ref: OutRef): Promise<OrderRef> {
    const order = await getOrder(this.provider, this.deployment, ref);
    if (order === null) throw new Error(`No order at ${ref.txHash}#${ref.outputIndex}`);
    return order;
  }

  async vaultTotal(market: string) {
    return vaultTotal(this.provider, this.deployment, await this.market(market));
  }

  /** Share holdings of an address (default: the wallet's). */
  async positions(address?: string): Promise<Position[]> {
    return positions(this.provider, this.deployment, address ?? (await this.address()));
  }

  /** The wallet's change address. */
  async address(): Promise<string> {
    return (await this.builder.readPayer(this.wallet)).changeAddress;
  }

  /** The wallet's payment key credential. */
  async keyCredential(): Promise<Credential> {
    return { kind: "key", hash: paymentKeyHash(await this.address()) };
  }

  // ------------------------------------------------------------ transactions

  /** Build parts with the wallet paying. */
  build(parts: PartEntry[]): Promise<BuiltTx> {
    return this.builder.build(parts, { payer: this.wallet });
  }

  private async window(): Promise<{ from: number; until: number }> {
    const from = await this.now();
    return { from, until: from + this.ttlMs };
  }

  /**
   * Create a market. With `document`, the question document's text is
   * published in the same transaction as a CIP-20 message (metadata label
   * 674), so anyone can read it back from chain and check it against
   * `terms.question`.
   */
  async createMarket(terms: MarketTerms, opts: { document?: string } = {}): Promise<{ built: BuiltTx; marketId: string }> {
    const [settings, { utxos }, cpus, { until }] = await Promise.all([
      this.settings(),
      payerUtxos(this.builder, this.wallet),
      this.coinsPerUtxoSize(),
      this.window(),
    ]);
    const seed = pickSeed(utxos);
    const parts = createMarketParts({
      deployment: this.deployment,
      seed,
      settings,
      terms,
      validUntil: until,
      coinsPerUtxoSize: cpus,
    });
    const built = await this.build(
      opts.document === undefined ? parts : [...parts, message({ label: "question", text: opts.document })],
    );
    return { built, marketId: marketIdFromSeed(seed.input) };
  }

  async resolve(market: string, outcome: Outcome): Promise<BuiltTx> {
    const [ref, cpus, { from, until }] = await Promise.all([
      this.market(market),
      this.coinsPerUtxoSize(),
      this.window(),
    ]);
    return this.build(
      resolveMarketParts({
        deployment: this.deployment,
        market: ref,
        outcome,
        validFrom: from,
        validUntil: until,
        coinsPerUtxoSize: cpus,
      }),
    );
  }

  async mintSets(market: string, sets: bigint): Promise<BuiltTx> {
    const [ref, settings, cpus, { until }] = await Promise.all([
      this.market(market),
      this.settings(),
      this.coinsPerUtxoSize(),
      this.window(),
    ]);
    return this.build(
      mintSetsParts({ deployment: this.deployment, market: ref, settings, sets, validUntil: until, coinsPerUtxoSize: cpus }),
    );
  }

  async burnSets(market: string, sets: bigint): Promise<BuiltTx> {
    const ref = await this.market(market);
    const [vaults, cpus] = await Promise.all([listVaults(this.provider, this.deployment, ref), this.coinsPerUtxoSize()]);
    return this.build(burnSetsParts({ deployment: this.deployment, market: ref, vaults, sets, coinsPerUtxoSize: cpus }));
  }

  /**
   * Redeem shares of a settled market; by default every share of it the wallet
   * holds. Returns the payout, the fee the market keeps, and what the wallet
   * receives.
   */
  async redeem(
    market: string,
    amounts?: { yes?: bigint; no?: bigint },
  ): Promise<{ built: BuiltTx; payout: bigint; fee: bigint; net: bigint }> {
    const ref = await this.market(market);
    const [vaults, cpus, now, held] = await Promise.all([
      listVaults(this.provider, this.deployment, ref),
      this.coinsPerUtxoSize(),
      this.now(),
      this.positions(),
    ]);
    const position = held.find((h) => h.market === market) ?? { yes: 0n, no: 0n };
    const yes = amounts?.yes ?? position.yes;
    const no = amounts?.no ?? position.no;
    const outcome = settlementOutcome(ref.datum, now);
    if (outcome === null) throw new Error("The market is not settled yet");
    const built = await this.build(
      redeemParts({ deployment: this.deployment, market: ref, vaults, yes, no, now, coinsPerUtxoSize: cpus }),
    );
    return { built, ...redemptionFor(ref.datum, outcome, yes, no) };
  }

  async placeOrder(p: {
    market: string;
    side: Side;
    kind: OrderKind;
    price: bigint;
    quantity: bigint;
    /** POSIX ms; default the market's close (see placeOrderParts). */
    expires?: number;
    owner?: Credential;
  }): Promise<BuiltTx> {
    const [ref, owner, cpus] = await Promise.all([
      this.market(p.market),
      p.owner ? Promise.resolve(p.owner) : this.keyCredential(),
      this.coinsPerUtxoSize(),
    ]);
    return this.build(
      placeOrderParts({ ...p, deployment: this.deployment, market: ref, owner, coinsPerUtxoSize: cpus }),
    );
  }

  async fill(order: OutRef, quantity: bigint): Promise<BuiltTx> {
    const [ref, cpus, { until }] = await Promise.all([this.order(order), this.coinsPerUtxoSize(), this.window()]);
    const market = await this.market(ref.datum.market);
    return this.build(
      fillOrderParts({
        deployment: this.deployment,
        market,
        order: ref,
        quantity,
        validUntil: until,
        coinsPerUtxoSize: cpus,
      }),
    );
  }

  async cancel(order: OutRef): Promise<BuiltTx> {
    return this.build(cancelOrderParts({ deployment: this.deployment, order: await this.order(order) }));
  }

  async matchBids(yesBid: OutRef, noBid: OutRef, quantity: bigint): Promise<BuiltTx> {
    const [yes, no, settings, cpus, { until }] = await Promise.all([
      this.order(yesBid),
      this.order(noBid),
      this.settings(),
      this.coinsPerUtxoSize(),
      this.window(),
    ]);
    const market = await this.market(yes.datum.market);
    return this.build(
      matchBidsParts({
        deployment: this.deployment,
        market,
        settings,
        yesBid: yes,
        noBid: no,
        quantity,
        validUntil: until,
        coinsPerUtxoSize: cpus,
      }),
    );
  }

  async sweep(market: string): Promise<BuiltTx> {
    const ref = await this.market(market);
    const [vaults, cpus, now] = await Promise.all([
      listVaults(this.provider, this.deployment, ref),
      this.coinsPerUtxoSize(),
      this.now(),
    ]);
    return this.build(sweepParts({ deployment: this.deployment, market: ref, vaults, now, coinsPerUtxoSize: cpus }));
  }

  /**
   * Propose new protocol params (the wallet must hold the Settings key). The
   * proposal can be applied `applyDelay` after its validity window (`ttlMs`,
   * default `PROPOSE_TTL_MS`) ends.
   */
  async proposeParams(
    update: Partial<ProtocolParams>,
    ttlMs?: number,
  ): Promise<{ built: BuiltTx; applyAfter: number; params: ProtocolParams }> {
    const [snapshot, now] = await Promise.all([this.settings(), this.now()]);
    const params = { ...snapshot.params, ...update };
    const { parts, applyAfter } = proposeSettingsParts({
      settings: this.deployment.settings,
      snapshot,
      params,
      validFrom: now,
      ttlMs,
    });
    return { built: await this.build(parts), applyAfter, params };
  }

  /** Apply the pending proposal once its delay has passed. */
  async applyParams(): Promise<BuiltTx> {
    const [snapshot, now] = await Promise.all([this.settings(), this.now()]);
    return this.build(applySettingsParts({ settings: this.deployment.settings, snapshot, validFrom: now }));
  }

  // ------------------------------------------------------------ optimistic resolution

  /** The start of the slot holding `time` (a bound the chain keeps exactly). */
  slotStart(time: number): number {
    return this.builder.timeAt(this.builder.slotAt(time));
  }

  assertions(market?: string): Promise<AssertionRef[]> {
    return listAssertions(this.provider, this.deployment, market);
  }

  /** An assertion by out ref; throws when it is not (or no longer) there. */
  async assertion(ref: OutRef): Promise<AssertionRef> {
    const a = await getAssertion(this.provider, this.deployment, ref);
    if (a === null) throw new Error(`No assertion at ${ref.txHash}#${ref.outputIndex}`);
    return a;
  }

  async courtStatus(ref: OutRef): Promise<CourtStatus> {
    return courtStatus(this.provider, this.deployment, await this.assertion(ref));
  }

  receiptFor(poll: string) {
    return receiptFor(this.provider, this.deployment, poll);
  }

  /** A poll by name; throws once it is closed. */
  async poll(name: string): Promise<PollRef> {
    const poll = await getPoll(this.provider, this.deployment, name);
    if (poll === null) throw new Error(`No open poll ${name}`);
    return poll;
  }

  daoSettings() {
    return fetchDaoSettings(this.provider, this.deployment);
  }

  /** The wallet's DAO stake positions (largest first). */
  async stakePositions(): Promise<StakeRef[]> {
    const key = paymentKeyHash(await this.address());
    return (await stakePositions(this.provider, this.deployment, key)).sort((a, b) => (b.stake > a.stake ? 1 : -1));
  }

  /** Assert `outcome` for a market resolved by the optimistic resolver. */
  async assert(market: string, outcome: Outcome): Promise<{ built: BuiltTx; assertionId: string }> {
    const [ref, { utxos, address }, cpus, now] = await Promise.all([
      this.market(market),
      payerUtxos(this.builder, this.wallet),
      this.coinsPerUtxoSize(),
      this.now(),
    ]);
    const seed = pickSeed(utxos);
    const latest = ref.datum.resolveDeadline - ref.datum.courtWindow - ref.datum.liveness;
    const validUntil = this.slotStart(Math.min(now + this.stampTtlMs, latest));
    const parts = assertParts({
      deployment: this.deployment,
      market: ref,
      seed,
      outcome,
      proposer: address,
      validFrom: now,
      validUntil,
      coinsPerUtxoSize: cpus,
    });
    return { built: await this.build(parts), assertionId: marketIdFromSeed(seed.input) };
  }

  /** The protocol's court seat (its current UTxO), or null if this deployment has none yet. */
  seat(): Promise<StakeRef | null> {
    return findSeat(this.provider, this.deployment);
  }

  /**
   * Dispute a pending assertion: add the market's bond and open its court (a
   * DAO poll) in the same transaction. The poll is opened from the protocol's
   * court seat by default; pass `{ own: true }` (or a position) to open it from
   * the wallet's own stake (the smallest position meeting the create
   * threshold; a position that opens a poll cannot vote on it).
   */
  async dispute(ref: OutRef, opts: { own?: boolean; stake?: StakeRef } = {}): Promise<{ built: BuiltTx; poll: string }> {
    const a = await this.assertion(ref);
    const [market, now, address, dao, cpus] = await Promise.all([
      this.market(a.datum.market),
      this.now(),
      this.address(),
      this.daoSettings(),
      this.coinsPerUtxoSize(),
    ]);
    let stake = opts.stake ?? null;
    if (!stake && !opts.own) {
      stake = await this.seat();
      if (!stake) throw new Error("This deployment has no court seat: dispute with { own: true } (stake court tokens first)");
    }
    if (!stake) {
      const positions = await this.stakePositions();
      stake =
        [...positions].sort((x, y) => (x.stake > y.stake ? 1 : -1)).find((p) => p.stake >= dao.thresholds.create) ?? null;
      if (!stake) throw new Error("No stake position of the wallet meets the create threshold: stake court tokens first");
    }
    const validUntil = this.slotStart(Math.min(now + this.stampTtlMs, a.datum.livenessEnd));
    const built = await this.build(
      disputeParts({
        deployment: this.deployment,
        assertion: a,
        market,
        disputer: address,
        stake,
        dao,
        validFrom: now,
        validUntil,
        coinsPerUtxoSize: cpus,
      }),
    );
    return { built, poll: pollNameFor(stake) };
  }

  /** Open a DAO stake position with `amount` court tokens. */
  async stake(amount: bigint): Promise<BuiltTx> {
    const { utxos, address } = await payerUtxos(this.builder, this.wallet);
    return this.build(
      stakeParts({ deployment: this.deployment, seed: pickSeed(utxos), ownerKeyHash: paymentKeyHash(address), amount }),
    );
  }

  /** Advance a draft poll to voting. */
  async acceptPoll(name: string): Promise<BuiltTx> {
    return this.build(acceptPollParts({ deployment: this.deployment, poll: await this.poll(name) }));
  }

  /** Vote a ruling on a poll with the wallet's stake position (default: the largest). */
  async vote(name: string, ruling: Outcome, stake?: StakeRef): Promise<BuiltTx> {
    const [poll, dao, positions, now] = await Promise.all([
      this.poll(name),
      this.daoSettings(),
      stake ? Promise.resolve([stake]) : this.stakePositions(),
      this.now(),
    ]);
    const position = positions.find((p) => !p.datum.locks.some((l) => l.proposalId === name));
    if (!position) throw new Error("No stake position of the wallet can vote on this poll");
    return this.build(
      votePollParts({ deployment: this.deployment, poll, stake: position, ruling, daoSettingsUtxo: dao.utxo, validFrom: now }),
    );
  }

  /** Move a poll to its tally once voting has ended. */
  async endVoting(name: string): Promise<BuiltTx> {
    const [poll, now] = await Promise.all([this.poll(name), this.now()]);
    return this.build(endVotingParts({ deployment: this.deployment, poll, validFrom: now }));
  }

  /** Count every vote cast on a tallying poll. */
  async tally(name: string): Promise<BuiltTx> {
    const [poll, votes, dao] = await Promise.all([
      this.poll(name),
      listVotes(this.provider, this.deployment, name),
      this.daoSettings(),
    ]);
    if (votes.length === 0) throw new Error("No votes to tally");
    return this.build(tallyPollParts({ deployment: this.deployment, poll, votes, daoSettingsUtxo: dao.utxo }));
  }

  /** Close a tallied poll; its winning ruling mints the court's receipt. */
  async closePoll(name: string): Promise<{ built: BuiltTx; ruling: Outcome | null }> {
    const [poll, now, cpus] = await Promise.all([this.poll(name), this.now(), this.coinsPerUtxoSize()]);
    const built = await this.build(closePollParts({ deployment: this.deployment, poll, validFrom: now, coinsPerUtxoSize: cpus }));
    return { built, ruling: pollWinner(poll.datum) };
  }

  /** Finalize an undisputed assertion after its liveness (resolves the market). */
  async finalize(ref: OutRef): Promise<BuiltTx> {
    const a = await this.assertion(ref);
    const [market, now, cpus] = await Promise.all([this.market(a.datum.market), this.now(), this.coinsPerUtxoSize()]);
    return this.build(
      finalizeParts({ deployment: this.deployment, assertion: a, market, validFrom: now, validUntil: now + this.ttlMs, coinsPerUtxoSize: cpus }),
    );
  }

  /**
   * Deposit `amount` more court tokens into the seat (possibly none): it also
   * prunes expired locks, and is allowed once the seat holds SEAT_PRUNE_THRESHOLD locks.
   */
  async depositToSeat(amount: bigint): Promise<BuiltTx> {
    const [seat, now] = await Promise.all([this.seat(), this.now()]);
    if (!seat) throw new Error("This deployment has no court seat");
    return this.build(seatDepositParts({ deployment: this.deployment, seat, amount, validFrom: now }));
  }

  /** Apply the court's ruling to a disputed assertion (resolves the market). */
  async rule(ref: OutRef): Promise<{ built: BuiltTx; ruling: Outcome }> {
    const a = await this.assertion(ref);
    if (a.datum.status.kind !== "Disputed") throw new Error("An undisputed assertion has no court");
    const [market, now, cpus, receipt] = await Promise.all([
      this.market(a.datum.market),
      this.now(),
      this.coinsPerUtxoSize(),
      this.receiptFor(a.datum.status.court),
    ]);
    if (receipt === null) throw new Error("The court has not ruled yet");
    const built = await this.build(
      ruleParts({
        deployment: this.deployment,
        assertion: a,
        market,
        receipt: receipt.utxo,
        validFrom: now,
        validUntil: now + this.ttlMs,
        coinsPerUtxoSize: cpus,
      }),
    );
    return { built, ruling: receipt.ruling };
  }

  /** Close an assertion that will not resolve its market (bonds per the resolver's rules). */
  async withdrawAssertion(ref: OutRef): Promise<BuiltTx> {
    const a = await this.assertion(ref);
    const status = a.datum.status;
    const [market, now, cpus, receipt] = await Promise.all([
      this.market(a.datum.market),
      this.now(),
      this.coinsPerUtxoSize(),
      status.kind === "Disputed" ? this.receiptFor(status.court) : Promise.resolve(null),
    ]);
    return this.build(
      withdrawAssertionParts({
        deployment: this.deployment,
        assertion: a,
        market,
        receipt: receipt?.utxo ?? null,
        now,
        coinsPerUtxoSize: cpus,
      }),
    );
  }
}
