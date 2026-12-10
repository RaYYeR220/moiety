import {
  type BuiltTx,
  type IFetcher,
  type ISubmitter,
  networkConfig,
  type NetworkInput,
  type PartEntry,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { type OrderBook, type OrderRef, cancelOrderParts, fillOrderParts, getOrder, listOrders, matchBidsParts, orderBook, placeOrderParts } from "./book.js";
import { chainTime, DEFAULT_COINS_PER_UTXO_SIZE, paymentKeyHash } from "./chain.js";
import type { Credential, OrderKind, OutRef, Outcome, ProtocolParams, Side } from "./codec.js";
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
};

export const DEFAULT_TTL_MS = 5 * 60 * 1000;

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

export class Moiety {
  readonly deployment: Deployment;
  readonly provider: MoietyProvider;
  readonly wallet: TxWallet;
  readonly builder: TxBuilder;
  readonly ttlMs: number;
  private coinsPerUtxo?: number;

  constructor(input: MoietyInput) {
    this.deployment = input.deployment;
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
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

  async createMarket(terms: MarketTerms): Promise<{ built: BuiltTx; marketId: string }> {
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
    const built = await this.build(parts);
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
    expires: number;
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
}
