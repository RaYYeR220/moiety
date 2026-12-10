import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { chainTime } from "./chain.js";
import { Moiety } from "./client.js";
import type { Deployment } from "./deployment.js";

// Node-only helpers: configuration from the environment, the provider and a
// mnemonic wallet, the deployment file, and waiting for the chain. Importing
// this in a browser bundle would pull in `node:fs`; frontends import the
// package root and bring their own wallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain is decided by the shared ../.env (the
// connection seam), never by naming the tool that wrote it:
//   • INDEXER_URL set → a local devnet: a YaciProvider on its
//     Blockfrost-compatible API; its faucet (YACI_ADMIN_URL) funds wallets.
//   • INDEXER_URL absent → Demeter's Blockfrost-compatible API (DEMETER_API_KEY).
export type ChainProvider = BlockfrostProvider | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; url: string };

export type MoietyEnv = {
  network: Network;
  /** "devnet" on a local devnet, else the network name: names the deployment file. */
  networkName: string;
  networkId: 0 | 1;
  provider: ProviderConfig;
  /** Mnemonic words of the signing wallet; null when MNEMONIC is unset (reads only). */
  mnemonic: string[] | null;
};

export type EnvResult = { ok: true; env: MoietyEnv } | { ok: false; missing: string[] };

/** The project root (two levels above this module: off-chain/src or off-chain/dist). */
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Load configuration from the environment: the shared `../.env` (network and
 * connection), then the gitignored `.env.local` (secrets), never overriding
 * what `process.env` already holds.
 */
export function loadEnv(envFiles = ["../.env", ".env.local", ".env"]): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false, quiet: true } as never);
  }
  const network = (process.env.CARDANO_NETWORK ?? "preview").trim() as Network;
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const missing: string[] = [];
  if (!(network in NETWORK_IDS)) missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) missing.push("DEMETER_API_KEY (or start a local devnet: INDEXER_URL)");
    provider = { kind: "blockfrost", url: demeterUrl(network in NETWORK_IDS ? network : "preview", apiKey) };
  }
  if (missing.length > 0) return { ok: false, missing };
  const words = (process.env.MNEMONIC ?? "").trim();
  return {
    ok: true,
    env: {
      network,
      networkName: provider.kind === "yaci" ? "devnet" : network,
      networkId: provider.kind === "yaci" ? 0 : NETWORK_IDS[network],
      provider,
      mnemonic: words ? words.split(/\s+/) : null,
    },
  };
}

/** Construct the chain provider described by the environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    return config.adminUrl ? new YaciProvider(config.url, config.adminUrl) : new YaciProvider(config.url);
  }
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A public network is known by name; a local devnet
 * is a `customNetwork` with its own slot clock: slot and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), start from the
 * latest block's time and slot.
 */
export async function resolveNetwork(env: MoietyEnv, provider: ChainProvider): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint: keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/** A mnemonic MeshWallet on the shared provider (its UTxO cache clears on submit). */
export async function createWallet(provider: ChainProvider, networkId: 0 | 1, words: string[]): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

/** A fresh throwaway mnemonic. */
export function brewMnemonic(): string[] {
  const brewed = MeshWallet.brew();
  return Array.isArray(brewed) ? brewed : String(brewed).split(" ");
}

// ---------------------------------------------------------------- deployment file

/**
 * Where a network's deployment is recorded: `MOIETY_DEPLOYMENT` when set,
 * else `<project root>/deployments/<networkName>.json`. It names public chain
 * data only; a devnet's goes stale when the devnet restarts.
 */
export function deploymentPath(networkName: string): string {
  const override = (process.env.MOIETY_DEPLOYMENT ?? "").trim();
  return override ? resolve(override) : resolve(PROJECT_ROOT, "deployments", `${networkName}.json`);
}

export function loadDeployment(path: string): Deployment | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf-8")) as Deployment;
}

export function saveDeployment(deployment: Deployment, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** Provider, network, wallet and (with a deployment) a Moiety client, from the environment. */
export async function connect(env: MoietyEnv, deployment?: Deployment) {
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  if (env.mnemonic === null) throw new Error("MNEMONIC is not set (see .env.example)");
  const wallet = await createWallet(provider, env.networkId, env.mnemonic);
  const moiety = deployment ? new Moiety({ provider, network, wallet, deployment }) : null;
  return { provider, network, wallet, moiety };
}

// ---------------------------------------------------------------- waiting

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). With
 * `address`, also until that address lists the tx's outputs, so the next
 * command does not read a stale wallet.
 */
export async function waitForTx(
  provider: ChainProvider,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      ) {
        return;
      }
    } catch {
      // not indexed yet
    }
    await wait(1000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** Wait until the chain's latest block reaches `time` (POSIX ms). */
export async function waitUntil(provider: ChainProvider, time: number, timeoutMs = 600_000): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("The chain did not advance in time");
    await wait(1000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the faucet (`ada` in ADA, not
 * lovelace). No-op elsewhere: fund the wallet yourself on public networks.
 */
export async function topupOnDevnet(provider: ChainProvider, address: string, ada: string): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
