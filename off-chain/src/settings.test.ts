import { type OutputPart, serializeData, type UTxO } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { flattenParts, minLovelace } from "./chain.js";
import { type ProtocolParams, protocolSettingsToData } from "./codec.js";
import {
  applySettingsParts,
  decodeSettingsDatum,
  launchSettingsParts,
  proposeSettingsParts,
  type SettingsDeployment,
  type SettingsSnapshot,
  settingsRefFor,
} from "./settings.js";

// The contracts-library Settings instance holding ProtocolSettings: derivation
// and datum handling are pure.

const TREASURY = "addr_test1qz802khcl7upeh45j95gfvjnf4rhtdjr8lhl7hp05qqa38kddmvl82ze7t6epxqrnhplncfxearujs2j0p66qw9lqxfss8kx2e";
const KEY = "ab".repeat(28);
const PARAMS: ProtocolParams = {
  paused: false,
  feeBps: 200,
  creationFee: 3_000_000n,
  treasury: TREASURY,
  bond: 10_000_000n,
  liveness: 3_600_000,
  courtWindow: 86_400_000,
  minClaimWindow: 604_800_000,
};
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: { txHash: "00".repeat(32), outputIndex: 0 },
  authKeyHash: KEY,
  applyDelay: 10_000,
};

const datumCbor = (current: ProtocolParams, next: ProtocolParams | null, nextApply: number | null) =>
  serializeData(
    settingsDatumToData({
      current: protocolSettingsToData(current),
      next: next === null ? null : protocolSettingsToData(next),
      nextApply,
    }),
    "Mesh",
  );

function snapshot(current: ProtocolParams, next: ProtocolParams | null = null, nextApply: number | null = null): SettingsSnapshot {
  const ref = settingsRefFor(DEPLOYMENT, 0);
  const cbor = datumCbor(current, next, nextApply);
  const utxo: UTxO = {
    input: { txHash: "11".repeat(32), outputIndex: 0 },
    output: {
      address: ref.address,
      amount: [
        { unit: "lovelace", quantity: "3000000" },
        { unit: ref.policyId + ref.tokenName, quantity: "1" },
      ],
      plutusData: cbor,
    },
  };
  return { utxo, ...decodeSettingsDatum(cbor, 0) };
}

describe("Settings", () => {
  it("derives the settings NFT and address from its seed, key and delay", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test1w")).toBe(true);
    for (const other of [
      { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } },
      { ...DEPLOYMENT, authKeyHash: "cd".repeat(28) },
      { ...DEPLOYMENT, applyDelay: 0 },
    ]) {
      expect(settingsRefFor(other, 0).policyId).not.toBe(ref.policyId);
    }
  });

  it("decodes the current params and a pending proposal", () => {
    const next = { ...PARAMS, paused: true, feeBps: 150 };
    const s = snapshot(PARAMS, next, 1_800_000_000_000);
    expect(s.params).toEqual(PARAMS);
    expect(s.pending).toEqual({ params: next, applyAfter: 1_800_000_000_000 });
    // The raw datum re-encodes to the exact same bytes.
    expect(serializeData(settingsDatumToData(s.datum), "Mesh")).toBe(s.utxo.output.plutusData);
    expect(snapshot(PARAMS).pending).toBeNull();
  });

  it("launches with enough lovelace to hold a pending proposal later", () => {
    const seed: UTxO = { input: { txHash: "22".repeat(32), outputIndex: 3 }, output: { address: TREASURY, amount: [{ unit: "lovelace", quantity: "50000000" }] } };
    const { parts, settings } = launchSettingsParts({ seed, authKeyHash: KEY, applyDelay: 10_000, params: PARAMS, networkId: 0 });
    expect(settings).toEqual({ seedUtxo: { txHash: "22".repeat(32), outputIndex: 3 }, authKeyHash: KEY, applyDelay: 10_000 });
    const out = flattenParts(parts).find((p) => p.kind === "output") as OutputPart;
    const ref = settingsRefFor(settings, 0);
    expect(out.output.address).toBe(ref.address);
    const lovelace = BigInt((out.output.amount as { coin: string }).coin);
    const withPending = minLovelace({
      address: ref.address,
      value: { [ref.policyId + ref.tokenName]: 1n },
      datum: { type: "inline", data: settingsDatumToData({ current: protocolSettingsToData(PARAMS), next: protocolSettingsToData(PARAMS), nextApply: 1_800_000_000_000 }) },
    });
    expect(lovelace).toBeGreaterThan(withPending);
    expect(() => launchSettingsParts({ seed, authKeyHash: KEY, applyDelay: 0, params: { ...PARAMS, feeBps: 5000 }, networkId: 0 })).toThrow(/fee_bps/);
    // Values new markets would refuse (the market validator's floors).
    for (const low of [{ bond: 999_999n }, { liveness: 9_999 }, { minClaimWindow: 9_999 }]) {
      expect(() => launchSettingsParts({ seed, authKeyHash: KEY, applyDelay: 0, params: { ...PARAMS, ...low }, networkId: 0 })).toThrow(/at least/);
    }
  });

  it("proposes after the validity window plus the apply delay, then applies", () => {
    const s = snapshot(PARAMS);
    const { parts, applyAfter } = proposeSettingsParts({ settings: DEPLOYMENT, snapshot: s, params: { ...PARAMS, paused: true }, validFrom: 1_000_000, ttlMs: 20_000 });
    expect(applyAfter).toBe(1_000_000 + 20_000 + 10_000);
    const guard = flattenParts(parts).find((p) => p.kind === "guard");
    expect(guard).toMatchObject({ credential: { value: KEY } });
    const pending = snapshot(PARAMS, { ...PARAMS, paused: true }, applyAfter);
    expect(() => applySettingsParts({ settings: DEPLOYMENT, snapshot: pending, validFrom: applyAfter - 1 })).toThrow();
    expect(applySettingsParts({ settings: DEPLOYMENT, snapshot: pending, validFrom: applyAfter })).not.toHaveLength(0);
  });
});
