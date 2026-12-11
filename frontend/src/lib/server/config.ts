// Server-side configuration: the network, the provider the /api/chain proxy
// forwards to, and the deployment record. Everything here reads process.env
// or the file system and never reaches the browser except through AppConfig.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Deployment } from "moiety-off-chain";

import type { AppConfig, AppNetwork, Explorer } from "../types";

const PUBLIC_NETWORKS = new Set(["preprod", "preview", "mainnet"]);

/** Tests in the on-chain suite (`aiken check`). */
export const ON_CHAIN_TESTS = 234;

const env = (name: string): string => (process.env[name] ?? "").trim();

/** The project root: the folder holding deployments/, spec/ and off-chain/. */
export function projectRoot(): string {
  const override = env("MOIETY_ROOT");
  if (override) return resolve(override);
  const cwd = process.cwd();
  return existsSync(resolve(cwd, "deployments")) || existsSync(resolve(cwd, "spec")) ? cwd : resolve(cwd, "..");
}

export function appNetwork(): AppNetwork {
  const name = env("CARDANO_NETWORK") || "preprod";
  if (name === "devnet" || PUBLIC_NETWORKS.has(name)) return name as AppNetwork;
  return "preprod";
}

export type Upstream = { base: string; headers: Record<string, string>; kind: "yaci" | "demeter" | "blockfrost" | "koios" };

// The public Koios hosts, by the network they serve.
const KOIOS_HOSTS: Record<string, AppNetwork> = { api: "mainnet", preprod: "preprod", preview: "preview" };

/**
 * Where /api/chain forwards to, or why it cannot. On a devnet: the Yaci Store
 * API (INDEXER_URL). On a public network, the first one set of: Demeter's
 * Blockfrost-compatible API (DEMETER_API_KEY), Blockfrost
 * (BLOCKFROST_PROJECT_ID), Koios (KOIOS_URL, with an optional KOIOS_TOKEN;
 * the public tier needs none), which the route answers through
 * `lib/server/koios.ts`.
 */
export function upstream(): { ok: true; upstream: Upstream } | { ok: false; problem: string } {
  const network = appNetwork();
  const indexer = env("INDEXER_URL");
  if (network === "devnet") {
    if (!indexer) return { ok: false, problem: "CARDANO_NETWORK=devnet needs INDEXER_URL (the Yaci Store API)" };
    return { ok: true, upstream: { base: indexer.replace(/\/+$/, ""), headers: {}, kind: "yaci" } };
  }
  const demeter = env("DEMETER_API_KEY");
  if (demeter) {
    return {
      ok: true,
      upstream: { base: `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`, headers: {}, kind: "demeter" },
    };
  }
  const blockfrost = env("BLOCKFROST_PROJECT_ID");
  if (blockfrost) {
    return {
      ok: true,
      upstream: { base: `https://cardano-${network}.blockfrost.io/api/v0`, headers: { project_id: blockfrost }, kind: "blockfrost" },
    };
  }
  const koios = env("KOIOS_URL").replace(/\/+$/, "");
  if (koios) {
    const host = /^https:\/\/(api|preprod|preview)\.koios\.rest\b/.exec(koios)?.[1];
    if (host && KOIOS_HOSTS[host] !== network) {
      return { ok: false, problem: `KOIOS_URL serves ${KOIOS_HOSTS[host]} but CARDANO_NETWORK is ${network}` };
    }
    const token = env("KOIOS_TOKEN");
    return {
      ok: true,
      upstream: { base: koios, headers: token ? { authorization: `Bearer ${token}` } : {}, kind: "koios" },
    };
  }
  return {
    ok: false,
    problem: `No chain provider: set KOIOS_URL (https://${network === "mainnet" ? "api" : network}.koios.rest/api/v1, no key needed), DEMETER_API_KEY or BLOCKFROST_PROJECT_ID in frontend/.env.local`,
  };
}

/** The deployment record for the configured network, or why there is none. */
export function loadDeployment(): { deployment: Deployment | null; problem: string | null; path: string } {
  const network = appNetwork();
  const override = env("MOIETY_DEPLOYMENT");
  const path = override ? resolve(override) : resolve(projectRoot(), "deployments", `${network}.json`);
  if (!existsSync(path)) {
    return { deployment: null, problem: `No Moiety deployment on ${network} yet (deployments/${network}.json)`, path };
  }
  try {
    const deployment = JSON.parse(readFileSync(path, "utf-8")) as Deployment;
    if (deployment.version !== 1 || !deployment.scripts?.market) {
      return { deployment: null, problem: `deployments/${network}.json is not a Moiety deployment record`, path };
    }
    return { deployment, problem: null, path };
  } catch (error) {
    return { deployment: null, problem: `deployments/${network}.json could not be read: ${(error as Error).message}`, path };
  }
}

function explorerFor(network: AppNetwork): Explorer {
  const custom = env("EXPLORER_URL").replace(/\/+$/, "");
  if (custom) return { tx: `${custom}/transaction/`, address: `${custom}/address/`, token: `${custom}/token/` };
  if (network === "devnet") return { tx: null, address: null, token: null };
  const host = network === "mainnet" ? "https://cardanoscan.io" : `https://${network}.cardanoscan.io`;
  return { tx: `${host}/transaction/`, address: `${host}/address/`, token: `${host}/token/` };
}

/** The faucet is on when a funding wallet is configured (or, on a devnet, its admin API). */
export function faucetMode(): "mnemonic" | "devnet" | null {
  if (env("DEMO_FAUCET_MNEMONIC")) return "mnemonic";
  if (appNetwork() === "devnet" && env("YACI_ADMIN_URL")) return "devnet";
  return null;
}

export const faucetLovelace = (): bigint => {
  const raw = env("DEMO_FAUCET_LOVELACE");
  return /^\d+$/.test(raw) ? BigInt(raw) : 25_000_000n;
};

const LABELS: Record<AppNetwork, string> = { preprod: "Preprod", preview: "Preview", mainnet: "Mainnet", devnet: "Devnet" };

export function appConfig(): AppConfig {
  const network = appNetwork();
  const up = upstream();
  const { deployment, problem } = loadDeployment();
  return {
    network,
    networkLabel: LABELS[network],
    deployment,
    deploymentProblem: problem,
    providerReady: up.ok,
    providerProblem: up.ok ? null : up.problem,
    explorer: explorerFor(network),
    faucet: { enabled: faucetMode() !== null, lovelace: faucetLovelace().toString() },
    repoUrl: env("REPO_URL") || "https://github.com/RaYYeR220/moiety",
    tests: { onChain: ON_CHAIN_TESTS },
  };
}
