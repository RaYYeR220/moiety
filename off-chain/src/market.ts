import {
  type IFetcher,
  mint,
  type PartEntry,
  referenceInput,
  serializeData,
  spend,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { authorizationParts, type ScriptAuthorizer } from "@contracts-library/meshjs";

import {
  blake2b224,
  blake2b256,
  DEFAULT_COINS_PER_UTXO_SIZE,
  isLovelace,
  minLovelace,
  outputAtLeast,
  utf8Hex,
  valueOf,
} from "./chain.js";
import {
  type AssetClass,
  createMarketRedeemer,
  type Credential,
  decodeMarketDatum,
  type MarketDatum,
  marketDatumToData,
  marketSnapshot,
  type OutRef,
  type Outcome,
  outRefToData,
  PARAM_FLOORS,
  type ProtocolParams,
  resolveRedeemer,
  treasuryTagToData,
  tryDecode,
} from "./codec.js";
import { type Deployment, marketNftUnit, marketPolicy, scriptInput } from "./deployment.js";
import type { SettingsSnapshot } from "./settings.js";

// Markets: a one-shot NFT carrying a market's immutable terms and, once, its
// outcome. Created against the Settings instance (not paused; fee, treasury,
// bond, liveness and court window snapshotted; creation fee to the treasury),
// resolved once by its resolver inside [close_time, resolve_deadline]. Every
// other transaction reads the market UTxO as a reference input. Browser-safe.

/** Highest fee a market may carry (on-chain `max_fee_bps`). */
export const MAX_FEE_BPS = 1000;

/** The terms a new market is created with (its fee comes from Settings). */
export type MarketTerms = {
  /** blake2b-256 of the canonical question document; see `questionHash`. */
  question: string;
  collateral: AssetClass;
  unit: bigint;
  closeTime: number;
  resolveDeadline: number;
  claimDeadline: number;
  resolver: Credential;
};

/** A market as read from chain. */
export type MarketRef = { id: string; utxo: UTxO; datum: MarketDatum };

/** Where a market stands at a given time. */
export type MarketPhase = "open" | "closed" | "resolved" | "expired";

/** The market id a seed yields: blake2b-224 of the CBOR of its out ref. */
export function marketIdFromSeed(seed: OutRef): string {
  return blake2b224(serializeData(outRefToData(seed), "Mesh"));
}

/** blake2b-256 of a question document's UTF-8 text: the `question` field. */
export const questionHash = (text: string): string => blake2b256(utf8Hex(text));

/**
 * A question document's canonical text: JSON with keys sorted at every level
 * and no insignificant whitespace (spec/market.md), the text that is hashed
 * and published.
 */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error("Numbers in a question document must be finite");
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v as object).sort()) {
        const item = (v as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = walk(item);
      }
      return out;
    }
    throw new Error(`Not JSON: ${typeof v}`);
  };
  return JSON.stringify(walk(value));
}

/**
 * Phase at time `now`: open (minting allowed) until `closeTime`, closed until
 * resolved or past `resolveDeadline` (then expired: Invalid).
 */
export function marketPhase(datum: MarketDatum, now: number): MarketPhase {
  if (datum.outcome !== null) return "resolved";
  if (now > datum.resolveDeadline) return "expired";
  if (now >= datum.closeTime) return "closed";
  return "open";
}

/** The outcome shares settle at: the recorded one, or Invalid once expired. */
export function settlementOutcome(datum: MarketDatum, now: number): Outcome | null {
  if (datum.outcome !== null) return datum.outcome;
  return now > datum.resolveDeadline ? "Invalid" : null;
}

/**
 * The checks the market validator applies to new terms (`well_formed`)
 * against the Settings they snapshot: sane values, and windows long enough for
 * an optimistic resolution (liveness plus a court) and for winners to claim.
 */
export function checkTerms(terms: MarketTerms, params: ProtocolParams): void {
  const fail = (msg: string) => {
    throw new Error(`Invalid market terms: ${msg}`);
  };
  if (!/^[0-9a-f]{64}$/.test(terms.question)) fail("question must be a 32-byte hash");
  const { policy, name } = terms.collateral;
  if (!isLovelace(terms.collateral) && (!/^[0-9a-f]{56}$/.test(policy) || name.length > 64)) {
    fail("collateral must be lovelace or a 28-byte policy with a name of at most 32 bytes");
  }
  if (terms.unit <= 0n || terms.unit % 2n !== 0n) fail("unit must be positive and even");
  if (!/^[0-9a-f]{56}$/.test(terms.resolver.hash)) fail("resolver must be a 28-byte hash");
  if (params.feeBps < 0 || params.feeBps > MAX_FEE_BPS) fail(`fee_bps must be in [0, ${MAX_FEE_BPS}]`);
  if (
    params.bond < PARAM_FLOORS.bond ||
    params.liveness < PARAM_FLOORS.liveness ||
    params.minClaimWindow < PARAM_FLOORS.minClaimWindow ||
    params.courtWindow < 0 ||
    params.creationFee < 0n
  ) {
    fail(
      `Settings hold parameters below the floors new markets enforce (bond >= ${PARAM_FLOORS.bond}, ` +
        `liveness >= ${PARAM_FLOORS.liveness} ms, min_claim_window >= ${PARAM_FLOORS.minClaimWindow} ms)`,
    );
  }
  const { closeTime, resolveDeadline, claimDeadline } = terms;
  if (!(closeTime < resolveDeadline)) fail("close_time must precede resolve_deadline");
  if (!(resolveDeadline - closeTime > params.liveness + params.courtWindow)) {
    fail(`the resolution window must exceed liveness + court window (${params.liveness + params.courtWindow} ms)`);
  }
  if (!(resolveDeadline < claimDeadline)) fail("resolve_deadline must precede claim_deadline");
  if (!(claimDeadline - resolveDeadline >= params.minClaimWindow)) {
    fail(`the claim window must last at least ${params.minClaimWindow} ms`);
  }
}

/**
 * The shortest windows Settings allows: the least `resolveDeadline -
 * closeTime` and `claimDeadline - resolveDeadline`, in ms.
 */
export const minimumWindows = (params: ProtocolParams) => ({
  resolve: params.liveness + params.courtWindow + 1,
  claim: Math.max(params.minClaimWindow, 1),
});

/**
 * Create a market: spend `seed`, mint the market NFT (named by the seed) into
 * the market address with its terms, pay the creation fee to the treasury
 * (tagged `CreationFee`), and read Settings. Valid until `validUntil`, capped
 * at the market's close.
 */
export function createMarketParts(p: {
  deployment: Deployment;
  /** Any UTxO of the payer; it is spent, which makes the market id unique. */
  seed: UTxO;
  settings: SettingsSnapshot;
  terms: MarketTerms;
  validUntil: number;
  validFrom?: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, seed, settings, terms } = p;
  if (settings.params.paused) throw new Error("The protocol is paused: no new markets");
  checkTerms(terms, settings.params);
  const seedRef = { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex };
  const market = marketIdFromSeed(seedRef);
  const until = Math.min(p.validUntil, terms.closeTime);
  if (p.validFrom !== undefined && until <= p.validFrom) {
    throw new Error("The market closes before the transaction could be valid");
  }
  const datum: MarketDatum = { ...terms, ...marketSnapshot(settings.params), outcome: null };
  const creationFee = settings.params.creationFee;
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  const nft = { [marketNftUnit(deployment, market)]: 1n };
  // Hold the minimum UTxO of the resolved market (a longer datum) from the
  // start, so resolution never has to add lovelace.
  const resolvedMin = minLovelace(
    {
      address: deployment.scripts.market.address,
      value: nft,
      datum: { type: "inline", data: marketDatumToData({ ...datum, outcome: "Invalid" }) },
    },
    cpus,
  );

  return [
    spend.pubKey({ utxo: seed, label: "seed" }),
    mint.plutus({
      label: "market-nft",
      script: scriptInput(deployment, "market"),
      redeemer: {
        data: (tx) => createMarketRedeemer({ seed: seedRef, outputIndex: tx.output("market") }),
      },
      assets: { [market]: 1n },
      policyId: marketPolicy(deployment),
    }),
    outputAtLeast(
      {
        label: "market",
        address: deployment.scripts.market.address,
        value: nft,
        datum: { type: "inline", data: marketDatumToData(datum) },
      },
      resolvedMin,
      cpus,
    ),
    creationFee > 0n &&
      outputAtLeast(
        {
          label: "creation-fee",
          address: settings.params.treasury,
          value: {},
          datum: { type: "inline", data: treasuryTagToData({ kind: "CreationFee", market }) },
        },
        creationFee,
        cpus,
      ),
    referenceInput({ utxo: settings.utxo, label: "settings" }),
    validity({ from: p.validFrom, until }),
  ];
}

/**
 * Resolve a market: its resolver records `outcome` once, inside
 * [close_time, resolve_deadline]. A key resolver signs (the parts carry the
 * required signer); a script resolver runs as a withdraw-0 described by
 * `authorizer` (or added by the caller with `{ manual: true }`).
 */
export function resolveMarketParts(p: {
  deployment: Deployment;
  market: MarketRef;
  outcome: Outcome;
  /** At or after the market's close (the chain's current time). */
  validFrom: number;
  validUntil: number;
  authorizer?: ScriptAuthorizer;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  const { datum } = market;
  if (datum.outcome !== null) throw new Error(`Market ${market.id} is already resolved`);
  if (p.validFrom < datum.closeTime) {
    throw new Error(`Trading is open until ${new Date(datum.closeTime).toISOString()}: resolve after it`);
  }
  const until = Math.min(p.validUntil, datum.resolveDeadline);
  if (until <= p.validFrom) {
    throw new Error("Outside the resolution window [close_time, resolve_deadline]");
  }
  // The outcome makes the datum longer: top the lovelace up if the minimum
  // UTxO grows (the validator lets it grow, never shrink).
  const { lovelace, ...tokens } = valueOf(market.utxo);
  return [
    authorizationParts(datum.resolver, p.authorizer),
    spend.plutus({
      label: "market-in",
      utxo: market.utxo,
      script: scriptInput(deployment, "market"),
      redeemer: {
        data: (tx) => resolveRedeemer({ outcome: p.outcome, outputIndex: tx.output("market") }),
      },
    }),
    outputAtLeast(
      {
        label: "market",
        address: market.utxo.output.address,
        value: tokens,
        datum: { type: "inline", data: marketDatumToData({ ...datum, outcome: p.outcome }) },
      },
      lovelace,
      p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE,
    ),
    validity({ from: p.validFrom, until }),
  ];
}

function toMarketRef(deployment: Deployment, utxo: UTxO): MarketRef | null {
  const prefix = marketPolicy(deployment);
  const nft = utxo.output.amount.find(
    (a) => a.unit.startsWith(prefix) && a.unit.length === prefix.length + 56 && a.quantity === "1",
  );
  const datum = tryDecode((d) => decodeMarketDatum(d, deployment.networkId), utxo.output.plutusData);
  if (nft === undefined || datum === null) return null;
  return { id: nft.unit.slice(prefix.length), utxo, datum };
}

/** Every market of the deployment. */
export async function listMarkets(fetcher: IFetcher, deployment: Deployment): Promise<MarketRef[]> {
  const utxos = await fetcher.fetchAddressUTxOs(deployment.scripts.market.address);
  return utxos
    .map((u) => toMarketRef(deployment, u))
    .filter((m): m is MarketRef => m !== null)
    .sort((a, b) => a.datum.closeTime - b.datum.closeTime);
}

/** One market by id, or null. */
export async function getMarket(
  fetcher: IFetcher,
  deployment: Deployment,
  id: string,
): Promise<MarketRef | null> {
  const utxos = await fetcher.fetchAddressUTxOs(
    deployment.scripts.market.address,
    marketNftUnit(deployment, id),
  );
  for (const utxo of utxos) {
    const market = toMarketRef(deployment, utxo);
    if (market !== null && market.id === id) return market;
  }
  return null;
}
