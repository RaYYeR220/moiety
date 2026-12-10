import {
  type IFetcher,
  mint,
  type PartEntry,
  referenceInput,
  spend,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  addTo,
  DEFAULT_COINS_PER_UTXO_SIZE,
  isLovelace,
  lovelaceOf,
  minLovelace,
  outputAtLeast,
  quantityOf,
  unitOf,
  valueOf,
} from "./chain.js";
import {
  decodeVaultDatum,
  type MarketDatum,
  type Outcome,
  settleRedeemer,
  treasuryTagToData,
  tryDecode,
  vaultDatumToData,
  vaultSpendRedeemer,
} from "./codec.js";
import {
  type Deployment,
  parseShareName,
  scriptInput,
  shareName,
  sharesPolicy,
} from "./deployment.js";
import { type MarketRef, settlementOutcome } from "./market.js";
import type { SettingsSnapshot } from "./settings.js";

// Shares: complete sets (one YES + one NO) minted against collateral locked in
// vault UTxOs tagged with the market id, burned back for one unit each, and
// once the market settles redeemed at the market's payout minus its fee.
// Vaults are sharded: each mint makes a new one; burns and redemptions spend
// as few as they need and leave the rest in one continuation vault.
// Browser-safe.

/** Basis-point denominator. */
export const BPS = 10_000n;

/** Collateral owed for burning `yes` YES and `no` NO shares under `outcome`. */
export function payoutFor(outcome: Outcome, unit: bigint, yes: bigint, no: bigint): bigint {
  if (yes < 0n || no < 0n) throw new Error("Share quantities must not be negative");
  switch (outcome) {
    case "YesWins":
      return yes * unit;
    case "NoWins":
      return no * unit;
    case "Invalid":
      return ((yes + no) * unit) / 2n;
  }
}

/** The fee a market retains from a payout: floor(payout × fee_bps / 10000). */
export const feeFor = (payout: bigint, feeBps: number): bigint => (payout * BigInt(feeBps)) / BPS;

/**
 * What a redemption may take out of the vaults: the payout minus the market's
 * fee on winning payouts. Invalid refunds carry no fee: every share pays
 * exactly half a unit.
 */
export function redemptionFor(
  datum: Pick<MarketDatum, "unit" | "feeBps">,
  outcome: Outcome,
  yes: bigint,
  no: bigint,
): { payout: bigint; fee: bigint; net: bigint } {
  const payout = payoutFor(outcome, datum.unit, yes, no);
  const fee = outcome === "Invalid" ? 0n : feeFor(payout, datum.feeBps);
  return { payout, fee, net: payout - fee };
}

/** A vault UTxO with its market and holdings. */
export type VaultRef = { utxo: UTxO; market: string; collateral: bigint; lovelace: bigint };

function toVaultRef(utxo: UTxO, datum: MarketDatum, market: string): VaultRef | null {
  const vault = tryDecode(decodeVaultDatum, utxo.output.plutusData);
  if (vault === null || vault.market !== market) return null;
  return {
    utxo,
    market,
    collateral: quantityOf(utxo, unitOf(datum.collateral)),
    lovelace: lovelaceOf(utxo),
  };
}

/** The vaults of one market, largest first. */
export async function listVaults(
  fetcher: IFetcher,
  deployment: Deployment,
  market: Pick<MarketRef, "id" | "datum">,
): Promise<VaultRef[]> {
  const utxos = await fetcher.fetchAddressUTxOs(deployment.scripts.shares.address);
  return utxos
    .map((u) => toVaultRef(u, market.datum, market.id))
    .filter((v): v is VaultRef => v !== null)
    .sort((a, b) => (a.collateral === b.collateral ? 0 : a.collateral > b.collateral ? -1 : 1));
}

/** Collateral (and lovelace) locked for one market, over all its vaults. */
export async function vaultTotal(
  fetcher: IFetcher,
  deployment: Deployment,
  market: Pick<MarketRef, "id" | "datum">,
): Promise<{ collateral: bigint; lovelace: bigint; vaults: number }> {
  const vaults = await listVaults(fetcher, deployment, market);
  return {
    collateral: vaults.reduce((t, v) => t + v.collateral, 0n),
    lovelace: vaults.reduce((t, v) => t + v.lovelace, 0n),
    vaults: vaults.length,
  };
}

/** Share holdings of an address, per market. */
export type Position = { market: string; yes: bigint; no: bigint };

/** Count the shares held by a list of UTxOs, per market. */
export function positionsOf(deployment: Deployment, utxos: readonly UTxO[]): Position[] {
  const policy = sharesPolicy(deployment);
  const byMarket = new Map<string, Position>();
  for (const utxo of utxos) {
    for (const { unit, quantity } of utxo.output.amount) {
      if (!unit.startsWith(policy)) continue;
      const share = parseShareName(unit.slice(policy.length));
      if (share === null) continue;
      const position = byMarket.get(share.market) ?? { market: share.market, yes: 0n, no: 0n };
      if (share.side === "Yes") position.yes += BigInt(quantity);
      else position.no += BigInt(quantity);
      byMarket.set(share.market, position);
    }
  }
  return [...byMarket.values()];
}

/** Share holdings of an address, per market. */
export async function positions(
  fetcher: IFetcher,
  deployment: Deployment,
  address: string,
): Promise<Position[]> {
  return positionsOf(deployment, await fetcher.fetchAddressUTxOs(address));
}

// ---------------------------------------------------------------- parts

const vaultParams = (deployment: Deployment, market: string, value: Record<string, bigint>) => ({
  label: "vault",
  address: deployment.scripts.shares.address,
  value,
  datum: { type: "inline" as const, data: vaultDatumToData({ market }) },
});

/** The least lovelace a vault output of this market needs. */
export function minVaultLovelace(
  deployment: Deployment,
  market: Pick<MarketRef, "id" | "datum">,
  collateral: bigint,
  coinsPerUtxoSize = DEFAULT_COINS_PER_UTXO_SIZE,
): bigint {
  const unit = unitOf(market.datum.collateral);
  const value = unit === "lovelace" || collateral === 0n ? {} : { [unit]: collateral };
  return minLovelace(vaultParams(deployment, market.id, value), coinsPerUtxoSize);
}

/** A new vault locking `amount` of the market's collateral. */
export function vaultOutput(
  deployment: Deployment,
  market: Pick<MarketRef, "id" | "datum">,
  amount: bigint,
  coinsPerUtxoSize: number,
) {
  const unit = unitOf(market.datum.collateral);
  if (unit === "lovelace") {
    return outputAtLeast(vaultParams(deployment, market.id, {}), amount, coinsPerUtxoSize);
  }
  return outputAtLeast(vaultParams(deployment, market.id, { [unit]: amount }), 0n, coinsPerUtxoSize);
}

/** Mint (positive) or burn (negative) shares of one market under `Settle [market]`. */
export const sharesMint = (deployment: Deployment, market: string, yes: bigint, no: bigint) => {
  const assets: Record<string, bigint> = {};
  if (yes !== 0n) assets[shareName("Yes", market)] = yes;
  if (no !== 0n) assets[shareName("No", market)] = no;
  return mint.plutus({
    label: "shares",
    script: scriptInput(deployment, "shares"),
    redeemer: { data: settleRedeemer({ markets: [market] }) },
    assets,
    policyId: sharesPolicy(deployment),
  });
};

/**
 * Take `outflow` collateral out of a market's vaults: spend the fewest vaults
 * that cover it and put the rest back in one continuation vault. For a
 * lovelace market a remainder below the minimum UTxO stays in the vault (so
 * slightly less than `outflow` is released); for a token market the vaults'
 * lovelace never leaves (the validator requires it).
 */
export function releaseParts(p: {
  deployment: Deployment;
  market: Pick<MarketRef, "id" | "datum">;
  vaults: readonly (VaultRef | UTxO)[];
  outflow: bigint;
  coinsPerUtxoSize?: number;
}): { parts: PartEntry[]; released: bigint } {
  const { deployment, market } = p;
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  if (p.outflow < 0n) throw new Error("Outflow must not be negative");
  if (p.outflow === 0n) return { parts: [], released: 0n };
  const ada = isLovelace(market.datum.collateral);
  const unit = unitOf(market.datum.collateral);
  const vaults = p.vaults
    .map((v) => ("utxo" in v ? v : toVaultRef(v, market.datum, market.id)))
    .filter((v): v is VaultRef => v !== null && v.market === market.id)
    .sort((a, b) => (a.collateral === b.collateral ? 0 : a.collateral > b.collateral ? -1 : 1));

  const picked: VaultRef[] = [];
  let total = 0n;
  for (const vault of vaults) {
    if (total >= p.outflow) {
      // A lovelace remainder too small to stand as a vault: merge one more.
      const rest = total - p.outflow;
      if (!(ada && rest > 0n && rest < minVaultLovelace(deployment, market, 0n, cpus))) break;
    }
    picked.push(vault);
    total += vault.collateral;
  }
  if (total < p.outflow) {
    throw new Error(
      `The vaults of market ${market.id} hold ${total} of its collateral; ${p.outflow} are owed`,
    );
  }

  let remaining = total - p.outflow;
  if (ada && remaining > 0n) {
    const min = minVaultLovelace(deployment, market, 0n, cpus);
    if (remaining < min) remaining = min;
  }
  const released = total - remaining;
  if (released <= 0n) {
    throw new Error(
      `The vaults of market ${market.id} cannot pay out: what is owed is below the minimum UTxO a vault keeps`,
    );
  }

  const spends = picked.map((vault, i) =>
    spend.plutus({
      label: `vault-in-${i}`,
      utxo: vault.utxo,
      script: scriptInput(deployment, "shares"),
      redeemer: { data: vaultSpendRedeemer("Release") },
    }),
  );
  let continuation: PartEntry = null;
  if (ada) {
    if (remaining > 0n) continuation = vaultOutput(deployment, market, remaining, cpus);
  } else {
    // Token market: the vaults' lovelace stays locked; the collateral that
    // remains (possibly none) goes back with it.
    const lovelace = picked.reduce((t, v) => t + v.lovelace, 0n);
    const value: Record<string, bigint> = remaining > 0n ? { [unit]: remaining } : {};
    continuation = outputAtLeast(vaultParams(deployment, market.id, value), lovelace, cpus);
  }
  return { parts: [...spends, continuation], released };
}

/**
 * Mint `sets` complete sets of an open market: `sets × unit` collateral into a
 * new vault, `sets` YES and `sets` NO shares to the payer. Reads the market and
 * Settings (not paused). Valid until `validUntil`, capped at the market's close.
 */
export function mintSetsParts(p: {
  deployment: Deployment;
  market: MarketRef;
  settings: SettingsSnapshot;
  sets: bigint;
  validUntil: number;
  validFrom?: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  if (p.sets <= 0n) throw new Error("Mint at least one set");
  if (market.datum.outcome !== null) throw new Error("The market is resolved");
  if (p.settings.params.paused) throw new Error("The protocol is paused: no new shares");
  const until = Math.min(p.validUntil, market.datum.closeTime);
  if (p.validFrom !== undefined && until <= p.validFrom) throw new Error("The market is closed");
  return [
    sharesMint(deployment, market.id, p.sets, p.sets),
    vaultOutput(
      deployment,
      market,
      p.sets * market.datum.unit,
      p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE,
    ),
    referenceInput({ utxo: market.utxo, label: "market" }),
    referenceInput({ utxo: p.settings.utxo, label: "settings" }),
    validity(p.validFrom === undefined ? { until } : { from: p.validFrom, until }),
  ];
}

/**
 * Burn `sets` complete sets of an unresolved market for one unit each, out of
 * its vaults. Works at any time and never reads Settings. On a resolved market,
 * use `redeemParts` (the payout rules and fee apply).
 */
export function burnSetsParts(p: {
  deployment: Deployment;
  market: MarketRef;
  vaults: readonly (VaultRef | UTxO)[];
  sets: bigint;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  if (p.sets <= 0n) throw new Error("Burn at least one set");
  if (market.datum.outcome !== null) throw new Error("The market is resolved: redeem instead");
  const release = releaseParts({
    deployment,
    market,
    vaults: p.vaults,
    outflow: p.sets * market.datum.unit,
    coinsPerUtxoSize: p.coinsPerUtxoSize,
  });
  return [
    sharesMint(deployment, market.id, -p.sets, -p.sets),
    release.parts,
    referenceInput({ utxo: market.utxo, label: "market" }),
  ];
}

/**
 * Redeem shares of a settled market: burn `yes` YES and `no` NO shares and take
 * their payout minus the market's fee out of the vaults (losing shares burn for
 * nothing). A market unresolved past its deadline settles as Invalid (half a
 * unit per share); the parts then start the validity range after the deadline.
 * `now` is the chain time the transaction is valid from.
 */
export function redeemParts(p: {
  deployment: Deployment;
  market: MarketRef;
  vaults: readonly (VaultRef | UTxO)[];
  yes: bigint;
  no: bigint;
  now: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  const { datum } = market;
  if (p.yes < 0n || p.no < 0n || p.yes + p.no === 0n) throw new Error("Redeem at least one share");
  const outcome = settlementOutcome(datum, p.now);
  if (outcome === null) throw new Error("The market is not settled yet");
  const { net } = redemptionFor(datum, outcome, p.yes, p.no);
  const release = releaseParts({
    deployment,
    market,
    vaults: p.vaults,
    outflow: net,
    coinsPerUtxoSize: p.coinsPerUtxoSize,
  });
  return [
    sharesMint(deployment, market.id, -p.yes, -p.no),
    release.parts,
    referenceInput({ utxo: market.utxo, label: "market" }),
    datum.outcome === null && validity({ from: Math.max(p.now, datum.resolveDeadline + 1) }),
  ];
}

/**
 * After the market's claim deadline, send everything its vaults hold to the
 * treasury the market snapshotted at creation, in one output tagged
 * `SweepOf`. Mints nothing and never reads Settings. Anyone may sweep.
 */
export function sweepParts(p: {
  deployment: Deployment;
  market: MarketRef;
  vaults: readonly (VaultRef | UTxO)[];
  now: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  if (p.now <= market.datum.claimDeadline) {
    throw new Error(`Vaults can be swept after ${new Date(market.datum.claimDeadline).toISOString()}`);
  }
  const vaults = p.vaults
    .map((v) => ("utxo" in v ? v : toVaultRef(v, market.datum, market.id)))
    .filter((v): v is VaultRef => v !== null && v.market === market.id);
  if (vaults.length === 0) throw new Error(`Market ${market.id} has no vaults to sweep`);
  let value: Record<string, bigint> = { lovelace: 0n };
  for (const vault of vaults) {
    for (const [unit, quantity] of Object.entries(valueOf(vault.utxo))) {
      value = addTo(value, unit, quantity);
    }
  }
  const { lovelace, ...tokens } = value;
  return [
    vaults.map((vault, i) =>
      spend.plutus({
        label: `vault-in-${i}`,
        utxo: vault.utxo,
        script: scriptInput(deployment, "shares"),
        redeemer: { data: vaultSpendRedeemer("Sweep") },
      }),
    ),
    outputAtLeast(
      {
        label: "sweep",
        address: market.datum.treasury,
        value: tokens,
        datum: {
          type: "inline",
          data: treasuryTagToData({ kind: "SweepOf", market: market.id }),
        },
      },
      lovelace!,
      p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE,
    ),
    referenceInput({ utxo: market.utxo, label: "market" }),
    validity({ from: p.now }),
  ];
}
