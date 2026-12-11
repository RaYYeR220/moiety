import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");

// The Moiety SDK is a local package (`moiety-off-chain` -> ../off-chain) with
// its own node_modules. Every import of Mesh resolves to this app's copy, so
// the browser bundle carries one Mesh and the types line up.
const meshAlias = {
  "@meshsdk/core": "./node_modules/@meshsdk/core",
  "@meshsdk/core-cst": "./node_modules/@meshsdk/core-cst",
};

const config: NextConfig = {
  reactStrictMode: true,
  agentRules: false,
  experimental: { agentUpgrade: false, agentFeedback: false },
  // The deployment records (../deployments) and the SDK (../off-chain) live
  // beside the app, at the project root.
  outputFileTracingRoot: projectRoot,
  // The server reads the deployment record at run time; ship it with every
  // server route when the app is deployed on its own.
  outputFileTracingIncludes: { "/**": ["../deployments/*.json"] },
  turbopack: {
    root: projectRoot,
    resolveAlias: meshAlias,
  },
  // Server routes (the faucet) load Mesh with Node's own resolver.
  serverExternalPackages: [
    "@meshsdk/core",
    "@meshsdk/core-cst",
    "@meshsdk/provider",
    "@meshsdk/wallet",
    "@meshsdk/transaction",
    "@meshsdk/common",
  ],
};

export default config;
