import {
  type BuiltTxData,
  type NativeScript,
  output,
  type PartEntry,
  type PlutusScriptInput,
} from "@meshsdk/core";

import {
  type Blueprint,
  LANGUAGE_VERSION,
  moietyScripts,
  type MoietyScripts,
  requireBlueprint,
  UNSPENDABLE_SCRIPT,
  unspendableAddress,
} from "./blueprint.js";
import type { OutRef, Side } from "./codec.js";
import type { CourtDeployment, DaoDeployment } from "./dao.js";
import { type SettingsDeployment, settingsRefFor } from "./settings.js";

// A Moiety deployment: one Settings instance and the market, shares and book
// validators bound to it, with the UTxOs holding them as reference scripts. It
// is plain JSON (persisted as deployments/<network>.json by the CLI) so a
// frontend can load it as is. Every parts builder takes it.

/** The validators this package drives. */
export type ScriptName = "market" | "shares" | "book";
export const SCRIPT_NAMES: readonly ScriptName[] = ["market", "shares", "book"];

/** A deployed validator. */
export type DeployedScript = {
  /** Script hash (= policy id for `market` and `shares`). */
  hash: string;
  /** Canonical enterprise script address. */
  address: string;
  /** The UTxO carrying it as a reference script, once published. */
  reference: OutRef | null;
};

export type Deployment = {
  version: 1;
  /** "devnet", "preview", "preprod" or "mainnet". */
  network: string;
  networkId: 0 | 1;
  settings: SettingsDeployment & { policyId: string; tokenName: string; address: string };
  scripts: Record<ScriptName, DeployedScript>;
  /** Where reference scripts live: an address no transaction can spend from. */
  referenceHolder: { address: string; script: NativeScript };
  /** The blueprint the hashes were derived from. */
  blueprint: { compiler: string | null; plutusVersion: string | null };
  /** Transactions that created the deployment. */
  transactions: { settings: string | null; referenceScripts: string | null; court?: string[] };
  deployedAt: string | null;
  /** The DAO acting as the court of the optimistic resolver (see dao.ts). */
  dao?: DaoDeployment;
  /** The three court ruling scripts. */
  court?: CourtDeployment;
  /** The optimistic resolver: markets naming `Script(resolver.hash)` resolve through it. */
  resolver?: DeployedScript;
};

/**
 * The deployment of a Settings instance, before its reference scripts are
 * published: every hash and address, derived from the bundled blueprint.
 */
export function planDeployment(
  settings: SettingsDeployment,
  network: string,
  networkId: 0 | 1,
  blueprint: Blueprint = requireBlueprint(),
): Deployment {
  const settingsRef = settingsRefFor(settings, networkId);
  const scripts = moietyScripts(settingsRef, networkId, blueprint);
  const deployed = (name: ScriptName): DeployedScript => ({
    hash: scripts[name].hash,
    address: scripts[name].address,
    reference: null,
  });
  return {
    version: 1,
    network,
    networkId,
    settings: { ...settings, ...settingsRef },
    scripts: { market: deployed("market"), shares: deployed("shares"), book: deployed("book") },
    referenceHolder: { address: unspendableAddress(networkId).address, script: UNSPENDABLE_SCRIPT },
    blueprint: {
      compiler: blueprint.preamble?.compiler?.version ?? null,
      plutusVersion: blueprint.preamble?.plutusVersion ?? null,
    },
    transactions: { settings: null, referenceScripts: null },
    deployedAt: null,
  };
}

const compiled = new WeakMap<Deployment, MoietyScripts>();

/**
 * The compiled, parameterised scripts of a deployment, re-derived from the
 * bundled blueprint. Throws when the blueprint no longer yields the recorded
 * hashes (the validators changed since the deployment: deploy again).
 */
export function deploymentScripts(deployment: Deployment): MoietyScripts {
  const cached = compiled.get(deployment);
  if (cached) return cached;
  const scripts = moietyScripts(deployment.settings, deployment.networkId);
  for (const name of SCRIPT_NAMES) {
    if (scripts[name].hash !== deployment.scripts[name].hash) {
      throw new Error(
        `The bundled blueprint derives ${name} = ${scripts[name].hash}, but the deployment ` +
          `records ${deployment.scripts[name].hash}. The validators changed: deploy again.`,
      );
    }
  }
  compiled.set(deployment, scripts);
  return scripts;
}

/** Throws unless the bundled blueprint matches the deployment. */
export function checkDeployment(deployment: Deployment): void {
  deploymentScripts(deployment);
}

/**
 * The script as a part takes it: the published reference script when there is
 * one, else the compiled script attached to the transaction.
 */
export function scriptInput(deployment: Deployment, name: ScriptName): PlutusScriptInput {
  const { hash, reference } = deployment.scripts[name];
  if (reference !== null) {
    return { reference, scriptHash: hash, version: LANGUAGE_VERSION };
  }
  const { code } = deploymentScripts(deployment)[name];
  return { code, version: LANGUAGE_VERSION };
}

const referenceLabel = (name: ScriptName) => `reference:${name}`;

/**
 * Publish the market, shares and book validators as reference scripts, each
 * on its own output at the unspendable holder address.
 */
export function publishReferenceScriptsParts(deployment: Deployment): PartEntry[] {
  const scripts = deploymentScripts(deployment);
  return SCRIPT_NAMES.map((name) =>
    output({
      label: referenceLabel(name),
      address: deployment.referenceHolder.address,
      value: {},
      scriptRef: { code: scripts[name].code, version: LANGUAGE_VERSION },
    }),
  );
}

/** The deployment with the reference-script UTxOs a publish transaction made. */
export function withReferenceScripts(deployment: Deployment, built: BuiltTxData): Deployment {
  const scripts = { ...deployment.scripts };
  for (const name of SCRIPT_NAMES) {
    const out = built.outputs.find((o) => o.label === referenceLabel(name));
    if (out === undefined) throw new Error(`The transaction has no ${name} reference script`);
    scripts[name] = { ...scripts[name], reference: { txHash: out.txHash, outputIndex: out.outputIndex } };
  }
  return {
    ...deployment,
    scripts,
    transactions: { ...deployment.transactions, referenceScripts: built.txHash },
  };
}

/** Market policy id (the market NFTs' policy). */
export const marketPolicy = (d: Deployment): string => d.scripts.market.hash;
/** Shares policy id (the outcome shares' policy). */
export const sharesPolicy = (d: Deployment): string => d.scripts.shares.hash;

/** Asset name of a share: 0x01 (YES) or 0x02 (NO) followed by the market id. */
export const shareName = (side: Side, market: string): string =>
  (side === "Yes" ? "01" : "02") + market;

/** Mesh unit of a share. */
export const shareUnit = (d: Deployment, side: Side, market: string): string =>
  sharesPolicy(d) + shareName(side, market);

/** Mesh unit of a market NFT. */
export const marketNftUnit = (d: Deployment, market: string): string => marketPolicy(d) + market;

/** The market and side of a share asset name, or null. */
export function parseShareName(name: string): { side: Side; market: string } | null {
  if (name.length !== 58) return null;
  const tag = name.slice(0, 2);
  if (tag !== "01" && tag !== "02") return null;
  return { side: tag === "01" ? "Yes" : "No", market: name.slice(2) };
}
