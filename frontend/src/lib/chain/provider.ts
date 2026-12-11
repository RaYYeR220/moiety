// The browser's view of the chain: Mesh's BlockfrostProvider pointed at this
// app's /api/chain proxy (which holds the provider key), wrapped so that
// identical reads made at the same moment share one request. Every submit
// clears what was kept, so a transaction is always built on fresh UTxOs.

import { BlockfrostProvider, customNetwork, type NetworkInput, type UTxO } from "@meshsdk/core";

import type { AppNetwork } from "../types";

const KEEP_MS = 2_500;

type Entry = { at: number; value: Promise<unknown> };

export type ChainProvider = BlockfrostProvider;

let shared: ChainProvider | null = null;

/** The shared provider. Builders, wallets and reads all use this one object. */
export function chainProvider(): ChainProvider {
  if (shared) return shared;
  const base = new BlockfrostProvider("/api/chain");
  const kept = new Map<string, Entry>();
  const remember = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = kept.get(key);
    if (hit && Date.now() - hit.at < KEEP_MS) return hit.value as Promise<T>;
    const value = load();
    kept.set(key, { at: Date.now(), value });
    value.catch(() => kept.delete(key));
    if (kept.size > 400) kept.clear();
    return value;
  };
  shared = new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      switch (prop) {
        case "fetchAddressUTxOs":
          return (address: string, asset?: string): Promise<UTxO[]> =>
            remember(`a:${address}:${asset ?? ""}`, () => target.fetchAddressUTxOs(address, asset));
        case "get":
          return (url: string) => remember(`g:${url}`, () => target.get(url));
        case "submitTx":
          return async (tx: string) => {
            kept.clear();
            return target.submitTx(tx);
          };
        default:
          return value.bind(target);
      }
    },
  });
  return shared;
}

/** A raw read through the proxy; throws an error carrying the HTTP status. */
export async function chainGet<T = unknown>(path: string): Promise<T> {
  const res = await fetch(`/api/chain/${path}`, { cache: "no-store", headers: { "x-soft-404": "1" } });
  const fail = (status: number, text: string) => {
    const error = new Error(`${path}: HTTP ${status} ${text.slice(0, 200)}`) as Error & { status?: number };
    error.status = status;
    return error;
  };
  if (!res.ok) throw fail(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as T | { notFound?: boolean };
  if (body && typeof body === "object" && !Array.isArray(body) && (body as { notFound?: boolean }).notFound === true) {
    throw fail(404, "not found");
  }
  return body as T;
}

let network: Promise<NetworkInput> | null = null;

/**
 * The network to build for. A public network is known by name; a local
 * devnet gets its slot clock from its genesis (else 1 s slots) and its latest
 * block, as the SDK's own command line does.
 */
export function buildNetwork(name: AppNetwork): Promise<NetworkInput> {
  if (name !== "devnet") return Promise.resolve(name);
  network ??= (async () => {
    let slotLengthMs = 1000;
    let epochLength = 432000;
    let magic: number | undefined;
    try {
      const genesis = await chainGet<{ slot_length?: number; epoch_length?: number; network_magic?: number }>("genesis");
      if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
      if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
      if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
    } catch {
      // no genesis endpoint: 1 s slots
    }
    const block = await chainGet<{ slot?: number; time?: number }>("blocks/latest");
    const slot = Number(block?.slot);
    const time = Number(block?.time);
    if (!Number.isFinite(slot) || !Number.isFinite(time)) throw new Error("The devnet returned no latest block");
    return customNetwork({ name: "devnet", magic, systemStart: time * 1000 - slot * slotLengthMs, slotLengthMs, epochLength });
  })().catch((error) => {
    network = null;
    throw error;
  });
  return network;
}
