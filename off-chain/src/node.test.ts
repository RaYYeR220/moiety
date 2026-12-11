import { BlockfrostProvider, KoiosProvider, YaciProvider } from "@meshsdk/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProvider, loadEnv } from "./node.js";

const KEYS = [
  "CARDANO_NETWORK",
  "INDEXER_URL",
  "YACI_ADMIN_URL",
  "DEMETER_API_KEY",
  "BLOCKFROST_PROJECT_ID",
  "KOIOS_URL",
  "KOIOS_TOKEN",
  "MNEMONIC",
];

describe("provider selection from the environment", () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // No env files: only what the test sets is read.
  const load = () => loadEnv([]);

  it("prefers a local devnet when INDEXER_URL is set", () => {
    process.env.INDEXER_URL = "http://localhost:8080/api/v1";
    process.env.KOIOS_URL = "https://preprod.koios.rest/api/v1";
    const r = load();
    expect(r.ok && r.env.provider.kind).toBe("yaci");
    expect(r.ok && r.env.networkName).toBe("devnet");
    if (r.ok) expect(createProvider(r.env.provider)).toBeInstanceOf(YaciProvider);
  });

  it("uses Demeter's Blockfrost-compatible API, keyed in the hostname", () => {
    process.env.CARDANO_NETWORK = "preprod";
    process.env.DEMETER_API_KEY = "dmtr_blockfrost1example";
    process.env.KOIOS_URL = "https://preprod.koios.rest/api/v1";
    const r = load();
    expect(r.ok && r.env.provider).toEqual({
      kind: "blockfrost",
      url: "https://dmtr_blockfrost1example.cardano-preprod.blockfrost-m1.demeter.run/api/v0",
    });
    if (r.ok) expect(createProvider(r.env.provider)).toBeInstanceOf(BlockfrostProvider);
  });

  it("falls back to a Blockfrost project id, then to Koios", () => {
    process.env.CARDANO_NETWORK = "preprod";
    process.env.BLOCKFROST_PROJECT_ID = "preprodExample";
    process.env.KOIOS_URL = "https://preprod.koios.rest/api/v1";
    let r = load();
    expect(r.ok && r.env.provider.kind).toBe("blockfrost-project");

    delete process.env.BLOCKFROST_PROJECT_ID;
    process.env.KOIOS_URL = "https://preprod.koios.rest/api/v1/";
    r = load();
    expect(r.ok && r.env.provider).toEqual({
      kind: "koios",
      url: "https://preprod.koios.rest/api/v1",
      token: undefined,
      network: "preprod",
    });
    expect(r.ok && r.env.networkName).toBe("preprod");
    if (r.ok) expect(createProvider(r.env.provider)).toBeInstanceOf(KoiosProvider);
  });

  it("refuses to start without any way to reach the chain", () => {
    process.env.CARDANO_NETWORK = "preprod";
    const r = load();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.missing.join(" ")).toMatch(/DEMETER_API_KEY, BLOCKFROST_PROJECT_ID or KOIOS_URL/);
  });

  it("rejects an unknown network name", () => {
    process.env.CARDANO_NETWORK = "testnet";
    process.env.KOIOS_URL = "https://preprod.koios.rest/api/v1";
    const r = load();
    expect(r.ok).toBe(false);
    expect(!r.ok && r.missing[0]).toMatch(/CARDANO_NETWORK/);
  });
});
