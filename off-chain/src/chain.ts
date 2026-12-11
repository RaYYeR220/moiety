import {
  cst,
  type Data,
  deserializeAddress,
  type IFetcher,
  mConStr,
  minCoin,
  output,
  type OutputParams,
  type OutputPart,
  type PartEntry,
  type TxPart,
  type UTxO,
} from "@meshsdk/core";

import type { AssetClass, OutRef, PlutusJson } from "./codec.js";

// Small chain-facing helpers shared by the parts builders: values, units,
// time, and output references. Browser-safe.

/** Whether an asset class is lovelace. */
export const isLovelace = (asset: AssetClass): boolean => asset.policy === "" && asset.name === "";

/** The Mesh unit of an asset class: "lovelace" or policy id + asset name. */
export const unitOf = (asset: AssetClass): string =>
  isLovelace(asset) ? "lovelace" : asset.policy + asset.name;

/** Quantity of `unit` held by a UTxO. */
export function quantityOf(utxo: UTxO, unit: string): bigint {
  return utxo.output.amount
    .filter((a) => a.unit === unit)
    .reduce((total, a) => total + BigInt(a.quantity), 0n);
}

/** Lovelace held by a UTxO. */
export const lovelaceOf = (utxo: UTxO): bigint => quantityOf(utxo, "lovelace");

/** A UTxO's value as the `{ unit: quantity }` record output parts take. */
export function valueOf(utxo: UTxO): Record<string, bigint> & { lovelace: bigint } {
  const value: Record<string, bigint> = { lovelace: 0n };
  for (const { unit, quantity } of utxo.output.amount) {
    value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
  }
  return value as Record<string, bigint> & { lovelace: bigint };
}

/** Add `delta` of `unit` to a value record, dropping units that reach zero (not lovelace). */
export function addTo(
  value: Record<string, bigint>,
  unit: string,
  delta: bigint,
): Record<string, bigint> & { lovelace: bigint } {
  const next: Record<string, bigint> = { lovelace: 0n, ...value };
  next[unit] = (next[unit] ?? 0n) + delta;
  if (next[unit]! < 0n) throw new Error(`Value would hold a negative quantity of ${unit}`);
  if (unit !== "lovelace" && next[unit] === 0n) delete next[unit];
  return next as Record<string, bigint> & { lovelace: bigint };
}

/** `txHash#index`. */
export const refString = (ref: OutRef): string => `${ref.txHash}#${ref.outputIndex}`;

/** Parse `txHash#index` (or `txHash:index`). */
export function parseRef(text: string): OutRef {
  const match = /^([0-9a-fA-F]{64})[#:](\d+)$/.exec(text.trim());
  if (!match) throw new Error(`Not an output reference (txHash#index): ${text}`);
  return { txHash: match[1]!.toLowerCase(), outputIndex: Number(match[2]) };
}

/** The out ref of a UTxO. */
export const refOf = (utxo: UTxO): OutRef => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});

export const sameRef = (a: OutRef, b: OutRef): boolean =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;

/** blake2b-224 of hex bytes. */
export const blake2b224 = (hex: string): string =>
  cst.blake2b.hash(hex as never, 28) as unknown as string;

/** blake2b-256 of hex bytes. */
export const blake2b256 = (hex: string): string =>
  cst.blake2b.hash(hex as never, 32) as unknown as string;

/** Hex encoding of a UTF-8 string. */
export const utf8Hex = (text: string): string =>
  Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  // `fetchLatestBlock` is the provider-neutral call (Blockfrost, Yaci, Koios);
  // fall back to the Blockfrost route for fetchers that lack it.
  const block = fetcher.fetchLatestBlock ? await fetcher.fetchLatestBlock() : await fetcher.get("blocks/latest");
  const time = Number(block.time);
  // Block times come in seconds from every provider Mesh wraps; guard anyway.
  return time > 1e12 ? time : time * 1000;
}

/** The payment key hash of an address, or throw. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/** Plutus data in its JSON form back to Mesh `Data`, exactly. */
export function jsonToData(json: PlutusJson): Data {
  if (Object.hasOwn(json, "fields")) {
    const c = json as { constructor: number | bigint; fields: PlutusJson[] };
    return mConStr(Number(c.constructor), c.fields.map(jsonToData));
  }
  if ("int" in json) return BigInt(json.int);
  if ("bytes" in json) return json.bytes;
  if ("list" in json) return json.list.map(jsonToData);
  if ("map" in json) return new Map(json.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  throw new Error("Not Plutus data");
}

/** Lovelace per byte of an output (the `coinsPerUtxoSize` protocol parameter). */
export const DEFAULT_COINS_PER_UTXO_SIZE = 4310;

/**
 * The least lovelace an output with these address, assets, datum and script
 * needs, whatever lovelace it ends up holding (priced with the widest coin
 * encoding).
 */
export function minLovelace(
  params: OutputParams,
  coinsPerUtxoSize = DEFAULT_COINS_PER_UTXO_SIZE,
): bigint {
  const value = { ...(params.value as Record<string, bigint>), lovelace: 2n ** 62n };
  return minCoin(output({ ...params, value }), { coinsPerUtxoSize });
}

/** An output holding at least `floor` lovelace and at least its minimum. */
export function outputAtLeast(
  params: Omit<OutputParams, "value"> & { value: Record<string, bigint> },
  floor: bigint,
  coinsPerUtxoSize = DEFAULT_COINS_PER_UTXO_SIZE,
): OutputPart {
  const min = minLovelace(params, coinsPerUtxoSize);
  const lovelace = floor > min ? floor : min;
  return output({ ...params, value: { ...params.value, lovelace } });
}

/** Flatten parts (nested lists, skipping false/null/undefined). */
export function flattenParts(parts: readonly PartEntry[]): TxPart[] {
  const out: TxPart[] = [];
  const walk = (entry: PartEntry) => {
    if (entry === false || entry === null || entry === undefined) return;
    if (Array.isArray(entry)) entry.forEach(walk);
    else out.push(entry as TxPart);
  };
  parts.forEach(walk);
  return out;
}
