import {
  applyParamsToScript,
  type Data,
  deserializeDatum,
  type NativeScript,
  type PlutusScript,
  resolveNativeScriptHash,
  resolveScriptHash,
  serializeData,
  serializeNativeScript,
  serializePlutusScript,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import type { PlutusJson } from "./codec.js";

// The on-chain blueprint and everything derived from it: compiled validators,
// their parameters applied, script hashes and canonical addresses. The
// blueprint is inlined at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so this module never touches the filesystem
// and runs in a browser as well as in Node.
//
// Parameter chain (every hash depends on the ones before it):
//
//   settings (contracts-library settings_typed: seed UTxO, auth, delay)
//     └─ market   (settings_policy, settings_token_name)
//          ├─ shares   (market_policy, settings_policy, settings_token_name)
//          │    └─ book     (market_policy, shares_policy)
//          └─ resolver (market_policy, proposal_policy, CourtEffects)
//   court    (proposal_policy, ruling)
//
// The resolver and court are not driven by this package yet: a deployment
// gains them by adding entries next to market/shares/book (see deployment.ts).

/** Plutus language version of every Moiety validator. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by `aiken build`. Only the fields this
 * package reads are named.
 */
export type Blueprint = {
  preamble?: {
    plutusVersion?: string;
    compiler?: { name?: string; version?: string };
    [key: string]: unknown;
  };
  validators: {
    title: string;
    compiledCode: string;
    hash?: string;
    datum?: { schema: SchemaNode; [key: string]: unknown };
    redeemer?: { schema: SchemaNode; [key: string]: unknown };
    parameters?: { title: string; schema: SchemaNode; [key: string]: unknown }[];
    [key: string]: unknown;
  }[];
  definitions?: Record<string, SchemaNode>;
  [key: string]: unknown;
};

/** A blueprint schema node (CIP-57, the subset Aiken emits). */
export type SchemaNode = {
  $ref?: string;
  title?: string;
  dataType?: "bytes" | "integer" | "list" | "map" | "constructor";
  items?: SchemaNode;
  anyOf?: SchemaNode[];
  index?: number;
  fields?: SchemaNode[];
  [key: string]: unknown;
};

export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** The bundled blueprint; throws when none was bundled. */
export function requireBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then rebuild the off-chain package.",
    );
  }
  return bundledBlueprint;
}

/**
 * The blueprint entry whose title ends in `<module>.<validator>.<purpose>` or
 * `<validator>.<purpose>`, e.g. "market.mint".
 */
export function findValidator(blueprint: Blueprint, suffix: string) {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator;
}

/** A parameterised script with its hash and canonical (no stake) address. */
export type ScriptInfo = PlutusScript & {
  /** Script hash: the payment credential, and the policy id of a minting validator. */
  hash: string;
  /** Enterprise script address (the canonical address the validators check). */
  address: string;
};

/** The settings instance every Moiety validator reads. */
export type SettingsId = { policyId: string; tokenName: string };

/** Parameterised Moiety validators, in parameter-chain order. */
export type MoietyScripts = { market: ScriptInfo; shares: ScriptInfo; book: ScriptInfo };

/** A script (any CBOR wrapping) with its hash and enterprise address. */
export function scriptInfo(code: string, networkId: number): ScriptInfo {
  const script: PlutusScript = { code, version: LANGUAGE_VERSION };
  return {
    ...script,
    hash: resolveScriptHash(code, LANGUAGE_VERSION),
    address: serializePlutusScript(script, undefined, networkId).address,
  };
}

/** A blueprint validator with its parameters applied. */
export function applied(blueprint: Blueprint, suffix: string, params: Data[], networkId: number) {
  const { compiledCode } = findValidator(blueprint, suffix);
  return scriptInfo(applyParamsToScript(compiledCode, params, "Mesh"), networkId);
}

/** `market(settings_policy, settings_token_name)`. */
export function marketScript(settings: SettingsId, networkId: number, blueprint = requireBlueprint()) {
  return applied(blueprint, "market.mint", [settings.policyId, settings.tokenName], networkId);
}

/** `shares(market_policy, settings_policy, settings_token_name)`. */
export function sharesScript(
  marketPolicy: string,
  settings: SettingsId,
  networkId: number,
  blueprint = requireBlueprint(),
) {
  return applied(
    blueprint,
    "shares.mint",
    [marketPolicy, settings.policyId, settings.tokenName],
    networkId,
  );
}

/** `book(market_policy, shares_policy)`. */
export function bookScript(
  marketPolicy: string,
  sharesPolicy: string,
  networkId: number,
  blueprint = requireBlueprint(),
) {
  return applied(blueprint, "book.spend", [marketPolicy, sharesPolicy], networkId);
}

/** The market, shares and book validators bound to one Settings instance. */
export function moietyScripts(
  settings: SettingsId,
  networkId: number,
  blueprint = requireBlueprint(),
): MoietyScripts {
  const market = marketScript(settings, networkId, blueprint);
  const shares = sharesScript(market.hash, settings, networkId, blueprint);
  const book = bookScript(market.hash, shares.hash, networkId, blueprint);
  return { market, shares, book };
}

/**
 * The native script `any []`, which no transaction can ever satisfy. Outputs
 * at its address can never be spent, so reference scripts published there stay
 * available forever.
 */
export const UNSPENDABLE_SCRIPT: NativeScript = { type: "any", scripts: [] };

/** Address and hash of the unspendable reference-script holder. */
export function unspendableAddress(networkId: number): { address: string; hash: string } {
  return {
    address: serializeNativeScript(UNSPENDABLE_SCRIPT, undefined, networkId).address,
    hash: resolveNativeScriptHash(UNSPENDABLE_SCRIPT),
  };
}

// ---------------------------------------------------------------- schema check

/**
 * Errors of `data` against a blueprint definition (e.g. "moiety/types/MarketDatum"),
 * or an empty list when it conforms. Checks constructor indices, field counts,
 * bytes, integers and lists, following `$ref`s.
 */
export function schemaErrors(
  definition: string,
  data: Data | PlutusJson,
  blueprint = requireBlueprint(),
): string[] {
  const json = isPlutusJson(data)
    ? data
    : deserializeDatum<PlutusJson>(serializeData(data as Data, "Mesh"));
  const errors: string[] = [];
  check({ $ref: `#/definitions/${definition.replaceAll("/", "~1")}` }, json, definition, blueprint, errors);
  return errors;
}

// Every JS object inherits a `constructor` property: test own properties only.
function isPlutusJson(value: unknown): value is PlutusJson {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Map) {
    return false;
  }
  return ["constructor", "int", "bytes", "list", "map"].some((key) => Object.hasOwn(value, key));
}

function resolveRef(node: SchemaNode, blueprint: Blueprint): SchemaNode {
  let current = node;
  while (current.$ref !== undefined) {
    const key = decodeURIComponent(current.$ref.replace("#/definitions/", "")).replaceAll("~1", "/");
    const next = blueprint.definitions?.[key];
    if (next === undefined) throw new Error(`Unknown schema reference ${current.$ref}`);
    current = next;
  }
  return current;
}

function check(
  node: SchemaNode,
  value: PlutusJson,
  path: string,
  blueprint: Blueprint,
  errors: string[],
): void {
  const schema = resolveRef(node, blueprint);
  if (schema.anyOf !== undefined) {
    if (!("fields" in value)) {
      errors.push(`${path}: expected a constructor`);
      return;
    }
    const index = Number(value.constructor);
    const variant = schema.anyOf.find((v) => v.index === index);
    if (variant === undefined) {
      errors.push(`${path}: constructor ${index} is not one of ${schema.title ?? "the schema"}`);
      return;
    }
    const fields = variant.fields ?? [];
    if (fields.length !== value.fields.length) {
      errors.push(`${path}: ${variant.title} takes ${fields.length} fields, got ${value.fields.length}`);
      return;
    }
    fields.forEach((field, i) =>
      check(field, value.fields[i]!, `${path}.${field.title ?? i}`, blueprint, errors),
    );
    return;
  }
  switch (schema.dataType) {
    case "bytes":
      if (!("bytes" in value)) errors.push(`${path}: expected bytes`);
      return;
    case "integer":
      if (!("int" in value)) errors.push(`${path}: expected an integer`);
      return;
    case "list":
      if (!("list" in value)) {
        errors.push(`${path}: expected a list`);
        return;
      }
      if (schema.items !== undefined) {
        value.list.forEach((item, i) => check(schema.items!, item, `${path}[${i}]`, blueprint, errors));
      }
      return;
    case "constructor":
      check({ anyOf: [schema] }, value, path, blueprint, errors);
      return;
    default:
      // `Data` (no dataType): anything goes.
      return;
  }
}
