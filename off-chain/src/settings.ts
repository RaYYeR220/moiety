import {
  deserializeDatum,
  type IFetcher,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  type UTxO,
} from "@meshsdk/core";
import {
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  settingsDatumToData,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { DEFAULT_COINS_PER_UTXO_SIZE, jsonToData, minLovelace } from "./chain.js";
import {
  decodeProtocolSettings,
  type OutRef,
  PARAM_FLOORS,
  type PlutusJson,
  type ProtocolParams,
  protocolSettingsToData,
} from "./codec.js";

// The protocol's Settings instance: a contracts-library `settings_typed` UTxO
// whose current value is `ProtocolSettings { params: ProtocolParams }`. Every
// Moiety validator is parameterised by its NFT (policy id + "settings").
// Changing a value takes two transactions: propose writes it as pending, apply
// makes it current once `applyDelay` ms have passed since the proposal's
// validity window closed. Browser-safe.

export { SETTINGS_TOKEN_NAME };

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay.
 */
export type SettingsDeployment = {
  seedUtxo: OutRef;
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The current value and any pending proposal. */
export type SettingsState = {
  params: ProtocolParams;
  pending: { params: ProtocolParams; applyAfter: number } | null;
};

/** The Settings UTxO, decoded. */
export type SettingsSnapshot = SettingsState & {
  utxo: UTxO;
  /** The raw datum, as the library's propose/apply parts take it. */
  datum: SettingsDatum;
};

/**
 * How long a propose transaction stays valid. It must outlast block production
 * plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 120_000;

/** The contracts-library parameters of a Settings deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/** The parameterised `settings_typed` script. */
export function settingsScriptFor(deployment: SettingsDeployment): PlutusScript {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT (policy id + token name) and the address holding it. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): { policyId: string; tokenName: string; address: string } {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

type RawSettingsDatum = { fields?: PlutusJson[] };

function optionJson(value: PlutusJson | undefined): PlutusJson | null {
  if (value === undefined || !Object.hasOwn(value, "fields")) return null;
  const c = value as { constructor: number | bigint; fields: PlutusJson[] };
  return Number(c.constructor) === 0 ? (c.fields[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettingsDatum(
  datumCbor: string,
  networkId: number,
): SettingsState & { datum: SettingsDatum } {
  const json = deserializeDatum<RawSettingsDatum>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  if (current === undefined) throw new Error("Not a Settings datum");
  const nextValue = optionJson(next);
  const nextApplyValue = optionJson(nextApply);
  const pending =
    nextValue !== null && nextApplyValue !== null && "int" in nextApplyValue
      ? {
          params: decodeProtocolSettings(nextValue, networkId),
          applyAfter: Number(nextApplyValue.int),
        }
      : null;
  return {
    params: decodeProtocolSettings(current, networkId),
    pending,
    datum: {
      current: jsonToData(current),
      next: nextValue === null ? null : jsonToData(nextValue),
      nextApply: pending === null ? null : pending.applyAfter,
    },
  };
}

/** The UTxO holding the settings NFT, or undefined. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: { policyId: string; tokenName: string; address: string },
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** Read and decode the Settings UTxO. */
export async function fetchSettings(
  fetcher: IFetcher,
  settings: { policyId: string; tokenName: string; address: string },
  networkId: number,
): Promise<SettingsSnapshot> {
  const utxo = await findSettingsUtxo(fetcher, settings);
  if (utxo === undefined) {
    throw new Error(`Settings UTxO not found at ${settings.address}. Deploy first.`);
  }
  return { utxo, ...decodeSettingsDatum(utxo.output.plutusData!, networkId) };
}

/** Client-side checks the market validator will enforce on the params. */
export function checkProtocolParams(p: ProtocolParams): void {
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > 1000) {
    throw new Error("fee_bps must be an integer in [0, 1000]");
  }
  if (p.creationFee < 0n) throw new Error("creation_fee must not be negative");
  // New markets snapshot these and refuse them below the floors.
  if (p.bond < PARAM_FLOORS.bond) throw new Error(`bond must be at least ${PARAM_FLOORS.bond} lovelace`);
  if (p.liveness < PARAM_FLOORS.liveness) throw new Error(`liveness must be at least ${PARAM_FLOORS.liveness} ms`);
  if (p.minClaimWindow < PARAM_FLOORS.minClaimWindow) {
    throw new Error(`min_claim_window must be at least ${PARAM_FLOORS.minClaimWindow} ms`);
  }
  if (p.courtWindow < 0) throw new Error("court_window must not be negative");
}

/**
 * Launch a Settings instance owned by `authKeyHash`: spend `seed`, mint the
 * settings NFT, lock it with `ProtocolSettings { params }`. Returns the parts
 * and the deployment to persist once the transaction is on chain.
 */
export function launchSettingsParts(p: {
  seed: UTxO;
  authKeyHash: string;
  applyDelay: number;
  params: ProtocolParams;
  networkId: 0 | 1;
  coinsPerUtxoSize?: number;
}): { parts: PartEntry[]; settings: SettingsDeployment } {
  checkProtocolParams(p.params);
  const settings: SettingsDeployment = {
    seedUtxo: { txHash: p.seed.input.txHash, outputIndex: p.seed.input.outputIndex },
    authKeyHash: p.authKeyHash,
    applyDelay: p.applyDelay,
  };
  const script = settingsScriptFor(settings);
  const { policyId, tokenName, address } = settingsRefFor(settings, p.networkId);
  const current = protocolSettingsToData(p.params);
  // Propose and apply keep the UTxO's lovelace as it is, so lock enough for
  // the largest datum it will hold: a pending value next to the current one,
  // with room for a longer treasury address.
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  const largest = minLovelace(
    {
      address,
      value: { [policyId + tokenName]: 1n },
      datum: {
        type: "inline",
        data: settingsDatumToData({ current, next: current, nextApply: Number.MAX_SAFE_INTEGER }),
      },
    },
    cpus,
  );
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(p.seed),
    datum: { current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: p.authKeyHash },
    networkId: p.networkId,
    minUtxoLovelace: largest + 128n * BigInt(cpus),
  });
  return { parts, settings };
}

/**
 * Propose new protocol params. Returns the parts and the earliest time (POSIX
 * ms) the proposal can be applied.
 */
export function proposeSettingsParts(p: {
  settings: SettingsDeployment;
  snapshot: SettingsSnapshot;
  params: ProtocolParams;
  validFrom: number;
  ttlMs?: number;
}): { parts: PartEntry[]; applyAfter: number } {
  checkProtocolParams(p.params);
  const timing = {
    validFrom: p.validFrom,
    applyDelay: p.settings.applyDelay,
    ttlMs: p.ttlMs ?? PROPOSE_TTL_MS,
  };
  const parts = proposeParts({
    ...timing,
    script: settingsScriptFor(p.settings),
    settingsUtxo: p.snapshot.utxo,
    datum: p.snapshot.datum,
    newValue: protocolSettingsToData(p.params),
    proposeAuth: { kind: "key", hash: p.settings.authKeyHash },
  });
  return { parts, applyAfter: proposalTiming(timing).nextApply };
}

/** Apply the pending proposal (valid from `validFrom` >= its applyAfter). */
export function applySettingsParts(p: {
  settings: SettingsDeployment;
  snapshot: SettingsSnapshot;
  validFrom: number;
}): PartEntry[] {
  return applyParts({
    script: settingsScriptFor(p.settings),
    settingsUtxo: p.snapshot.utxo,
    datum: p.snapshot.datum,
    validFrom: p.validFrom,
    applyAuth: { kind: "key", hash: p.settings.authKeyHash },
  });
}
