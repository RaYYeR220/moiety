import {
  deserializeAddress,
  deserializeDatum,
  type OutputPart,
  type PartEntry,
  serializeData,
  type TxPart,
  type UTxO,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, UNSPENDABLE_SCRIPT, unspendableAddress } from "./blueprint.js";
import { cancelOrderParts, fillOrderParts, matchBidsParts, placeOrderParts, toOrderRef } from "./book.js";
import { flattenParts, minLovelace } from "./chain.js";
import {
  decodeCreateMarketRedeemer,
  decodeMarketDatum,
  decodeOrderDatum,
  decodeResolveRedeemer,
  decodeTreasuryTag,
  decodeVaultDatum,
  LOVELACE,
  type MarketDatum,
  marketDatumToData,
  marketSnapshot,
  type OrderDatum,
  orderDatumToData,
  type PlutusJson,
  type ProtocolParams,
  vaultDatumToData,
} from "./codec.js";
import {
  type Deployment,
  deploymentScripts,
  planDeployment,
  publishReferenceScriptsParts,
  scriptInput,
  shareUnit,
} from "./deployment.js";
import { createMarketParts, marketIdFromSeed, type MarketRef, resolveMarketParts } from "./market.js";
import type { SettingsSnapshot } from "./settings.js";
import { minVaultLovelace, mintSetsParts, redeemParts, sweepParts } from "./shares.js";

// Parts shape, offline: every builder is pure, so its parts can be checked
// against the validators' rules without a chain. Needs the bundled blueprint.
const bundled = hasBundledBlueprint();

const ZERO_TX = "00".repeat(32);
const KEY = "ab".repeat(28);
const OTHER_KEY = "cd".repeat(28);
const TOKEN = { policy: "ef".repeat(28), name: "74555344" };
const TOKEN_UNIT = TOKEN.policy + TOKEN.name;
const TREASURY = "addr_test1qz802khcl7upeh45j95gfvjnf4rhtdjr8lhl7hp05qqa38kddmvl82ze7t6epxqrnhplncfxearujs2j0p66qw9lqxfss8kx2e";
const WALLET = TREASURY;
const T0 = 2_000_000_000_000;

const deploy = (outputIndex = 0, networkId: 0 | 1 = 0): Deployment =>
  planDeployment(
    { seedUtxo: { txHash: ZERO_TX, outputIndex }, authKeyHash: KEY, applyDelay: 0 },
    networkId === 0 ? "preview" : "mainnet",
    networkId,
  );

const utxo = (
  txByte: string,
  outputIndex: number,
  address: string,
  value: Record<string, bigint>,
  datum?: string,
): UTxO => ({
  input: { txHash: txByte.repeat(32), outputIndex },
  output: {
    address,
    amount: Object.entries(value).map(([unit, q]) => ({ unit, quantity: q.toString() })),
    ...(datum ? { plutusData: datum } : {}),
  },
});

const terms = (collateral = LOVELACE) => ({
  question: "77".repeat(32),
  collateral,
  unit: collateral === LOVELACE ? 2_000_000n : 1000n,
  closeTime: T0 + 100_000,
  resolveDeadline: T0 + 200_000,
  claimDeadline: T0 + 300_000,
  resolver: { kind: "key" as const, hash: KEY },
});

const PARAMS: ProtocolParams = {
  paused: false,
  feeBps: 200,
  creationFee: 3_000_000n,
  treasury: TREASURY,
  bond: 10_000_000n,
  liveness: 30_000,
  courtWindow: 20_000,
  minClaimWindow: 50_000,
};

function marketRef(d: Deployment, overrides: Partial<MarketDatum> = {}, collateral = LOVELACE): MarketRef {
  const datum: MarketDatum = { ...terms(collateral), ...marketSnapshot(PARAMS), outcome: null, ...overrides };
  const id = "11".repeat(28);
  return {
    id,
    datum,
    utxo: utxo("22", 0, d.scripts.market.address, { lovelace: 3_000_000n, [d.scripts.market.hash + id]: 1n }, serializeData(marketDatumToData(datum), "Mesh")),
  };
}

function settings(d: Deployment, overrides: Partial<ProtocolParams> = {}): SettingsSnapshot {
  return {
    utxo: utxo("33", 0, d.settings.address, { lovelace: 3_000_000n, [d.settings.policyId + d.settings.tokenName]: 1n }),
    params: { ...PARAMS, ...overrides },
    pending: null,
    datum: { current: 0, next: null, nextApply: null },
  };
}

const vault = (d: Deployment, market: string, txByte: string, value: Record<string, bigint>) =>
  utxo(txByte, 0, d.scripts.shares.address, value, serializeData(vaultDatumToData({ market }), "Mesh"));

function order(d: Deployment, datum: OrderDatum, value: Record<string, bigint>, txByte = "44"): UTxO {
  return utxo(txByte, 1, d.scripts.book.address, value, serializeData(orderDatumToData(datum), "Mesh"));
}

// ---- part inspection

const parts = (entries: PartEntry[]) => flattenParts(entries);
const outputs = (entries: PartEntry[]) => parts(entries).filter((p): p is OutputPart => p.kind === "output");
const byLabel = (entries: PartEntry[], label: string) => {
  const found = parts(entries).find((p) => p.label === label);
  if (!found) throw new Error(`no part labelled ${label}`);
  return found;
};
const outputLabelled = (entries: PartEntry[], label: string) => byLabel(entries, label) as OutputPart;

function valueOfOutput(part: OutputPart): Record<string, bigint> {
  const amount = part.output.amount as { coin?: string; multiasset?: Record<string, Record<string, string>> | null };
  const value: Record<string, bigint> = { lovelace: BigInt(amount.coin ?? "0") };
  for (const [policy, names] of Object.entries(amount.multiasset ?? {})) {
    for (const [name, q] of Object.entries(names)) value[policy + name] = BigInt(q);
  }
  return value;
}

const datumOf = (part: OutputPart): string =>
  (part.output.plutus_data as unknown as { value: { hex: string } }).value.hex;

const mintOf = (entries: PartEntry[]) => parts(entries).find((p) => p.kind === "mint") as Extract<TxPart, { kind: "mint" }>;
const spends = (entries: PartEntry[]) => parts(entries).filter((p) => p.kind === "spend") as Extract<TxPart, { kind: "spend" }>[];
const validityOf = (entries: PartEntry[]) =>
  parts(entries).find((p) => p.kind === "validity") as { from?: number; until?: number } | undefined;
const guards = (entries: PartEntry[]) =>
  parts(entries)
    .filter((p) => p.kind === "guard")
    .map((p) => (p as Extract<TxPart, { kind: "guard" }>).credential.value);
const referenceInputs = (entries: PartEntry[]) =>
  parts(entries)
    .filter((p) => p.kind === "referenceInput")
    .map((p) => p.label);

/** Run a deferred redeemer with outputs indexed by label order. */
function redeemerJson(part: TxPart, outputIndex: Record<string, number>): PlutusJson {
  const witness = (part as { witness: { redeemer: { data: unknown } } }).witness;
  const data = witness.redeemer.data as { type: string; build?: (ctx: unknown) => unknown };
  if (data.type !== "deferred" || !data.build) throw new Error("not a deferred redeemer");
  const built = data.build({ output: (label: string) => outputIndex[label] ?? -1 });
  return deserializeDatum<PlutusJson>(serializeData(built as never, "Mesh"));
}

describe.runIf(bundled)("deployment", () => {
  it("derives every hash and address along the parameter chain", () => {
    const d = deploy();
    for (const name of ["market", "shares", "book"] as const) {
      expect(d.scripts[name].hash).toMatch(/^[0-9a-f]{56}$/);
      expect(d.scripts[name].address.startsWith("addr_test1w")).toBe(true);
      expect(deserializeAddress(d.scripts[name].address).scriptHash).toBe(d.scripts[name].hash);
      expect(d.scripts[name].reference).toBeNull();
    }
    expect(new Set([d.scripts.market.hash, d.scripts.shares.hash, d.scripts.book.hash]).size).toBe(3);
    // Deterministic, and bound to the Settings instance all the way down.
    expect(deploy().scripts).toEqual(d.scripts);
    const other = deploy(1);
    expect(other.settings.policyId).not.toBe(d.settings.policyId);
    expect(other.scripts.market.hash).not.toBe(d.scripts.market.hash);
    expect(other.scripts.shares.hash).not.toBe(d.scripts.shares.hash);
    expect(other.scripts.book.hash).not.toBe(d.scripts.book.hash);
  });

  it("uses mainnet addresses on network id 1", () => {
    const d = deploy(0, 1);
    expect(d.scripts.market.address.startsWith("addr1w")).toBe(true);
    expect(d.scripts.market.hash).toBe(deploy().scripts.market.hash);
  });

  it("refuses a deployment the bundled blueprint does not reproduce", () => {
    const d = deploy();
    expect(() => deploymentScripts(d)).not.toThrow();
    const tampered = { ...d, scripts: { ...d.scripts, book: { ...d.scripts.book, hash: "00".repeat(28) } } };
    expect(() => deploymentScripts(tampered)).toThrow(/deploy again/);
  });

  it("attaches scripts until reference scripts are published, then refers to them", () => {
    const d = deploy();
    expect(scriptInput(d, "market")).toMatchObject({ version: "V3", code: deploymentScripts(d).market.code });
    const withRef = { ...d, scripts: { ...d.scripts, market: { ...d.scripts.market, reference: { txHash: ZERO_TX, outputIndex: 4 } } } };
    expect(scriptInput(withRef, "market")).toEqual({
      reference: { txHash: ZERO_TX, outputIndex: 4 },
      scriptHash: d.scripts.market.hash,
      version: "V3",
    });
  });

  it("publishes the three validators at an address no one can spend from", () => {
    const d = deploy();
    expect(UNSPENDABLE_SCRIPT).toEqual({ type: "any", scripts: [] });
    expect(d.referenceHolder.address).toBe(unspendableAddress(0).address);
    const outs = outputs(publishReferenceScriptsParts(d));
    expect(outs.map((o) => o.label)).toEqual(["reference:market", "reference:shares", "reference:book"]);
    for (const out of outs) {
      expect(out.output.address).toBe(d.referenceHolder.address);
      expect(out.output.script_ref).toBeDefined();
    }
  });
});

describe.runIf(bundled)("market parts", () => {
  const d = deploy();
  const seed = utxo("55", 2, WALLET, { lovelace: 100_000_000n });
  const id = marketIdFromSeed({ txHash: "55".repeat(32), outputIndex: 2 });

  it("creates a market: seed spent, NFT minted into the market address, fee paid and tagged", () => {
    const p = createMarketParts({ deployment: d, seed, settings: settings(d), terms: terms(), validUntil: T0 + 500_000 });
    expect(spends(p)[0]!.input).toMatchObject({ transaction_id: "55".repeat(32), index: 2 });
    const nft = mintOf(p);
    expect(nft.policyId).toBe(d.scripts.market.hash);
    expect(nft.assets).toEqual({ [id]: "1" });
    expect(decodeCreateMarketRedeemer(redeemerJson(nft, { market: 1 }))).toEqual({
      seed: { txHash: "55".repeat(32), outputIndex: 2 },
      outputIndex: 1,
    });

    const market = outputLabelled(p, "market");
    expect(market.output.address).toBe(d.scripts.market.address);
    const { lovelace, ...tokens } = valueOfOutput(market);
    expect(tokens).toEqual({ [d.scripts.market.hash + id]: 1n });
    // Enough for the resolved datum too (resolution never needs a top-up).
    const resolvedMin = minLovelace({
      address: d.scripts.market.address,
      value: tokens,
      datum: { type: "inline", data: marketDatumToData({ ...terms(), ...marketSnapshot(PARAMS), outcome: "Invalid" }) },
    });
    expect(lovelace).toBe(resolvedMin);
    // The terms, with fee, treasury, bond, liveness and court window snapshotted from Settings.
    expect(decodeMarketDatum(datumOf(market), 0)).toEqual({
      ...terms(),
      feeBps: 200,
      treasury: TREASURY,
      bond: 10_000_000n,
      liveness: 30_000,
      courtWindow: 20_000,
      outcome: null,
    });

    const fee = outputLabelled(p, "creation-fee");
    expect(fee.output.address).toBe(TREASURY);
    expect(valueOfOutput(fee).lovelace).toBe(3_000_000n);
    expect(decodeTreasuryTag(datumOf(fee))).toEqual({ kind: "CreationFee", market: id });

    expect(referenceInputs(p)).toEqual(["settings"]);
    expect(validityOf(p)?.until).toBe(T0 + 100_000); // capped at close_time
  });

  it("raises a creation fee below the minimum UTxO to it, and skips a zero fee", () => {
    const small = createMarketParts({ deployment: d, seed, settings: settings(d, { creationFee: 1n }), terms: terms(), validUntil: T0 });
    expect(valueOfOutput(outputLabelled(small, "creation-fee")).lovelace).toBeGreaterThan(1_000_000n);
    const free = createMarketParts({ deployment: d, seed, settings: settings(d, { creationFee: 0n }), terms: terms(), validUntil: T0 });
    expect(parts(free).some((x) => x.label === "creation-fee")).toBe(false);
  });

  it("refuses what the market validator refuses", () => {
    const make = (t: ReturnType<typeof terms>, s = settings(d)) =>
      () => createMarketParts({ deployment: d, seed, settings: s, terms: t, validUntil: T0 });
    expect(make(terms(), settings(d, { paused: true }))).toThrow(/paused/);
    expect(make({ ...terms(), unit: 3n })).toThrow(/even/);
    expect(make({ ...terms(), resolveDeadline: terms().closeTime })).toThrow(/precede/);
    expect(make({ ...terms(), claimDeadline: terms().resolveDeadline })).toThrow(/precede/);
    expect(make({ ...terms(), question: "00" })).toThrow(/32-byte/);
    expect(make(terms(), settings(d, { feeBps: 1001 }))).toThrow(/fee_bps/);
    // resolve_deadline − close_time must exceed liveness + court window (50 s here)...
    expect(make({ ...terms(), resolveDeadline: terms().closeTime + 50_000 })).toThrow(/liveness \+ court window/);
    expect(make({ ...terms(), resolveDeadline: terms().closeTime + 50_001, claimDeadline: terms().closeTime + 200_000 })).not.toThrow();
    // ...and claim_deadline − resolve_deadline must be at least min_claim_window (50 s).
    expect(make({ ...terms(), claimDeadline: terms().resolveDeadline + 49_999 })).toThrow(/claim window/);
    expect(make({ ...terms(), claimDeadline: terms().resolveDeadline + 50_000 })).not.toThrow();
    // New markets refuse parameters below the floors.
    expect(make(terms(), settings(d, { bond: 999_999n }))).toThrow(/floors/);
    expect(make(terms(), settings(d, { liveness: 9_999 }))).toThrow(/floors/);
    expect(make(terms(), settings(d, { minClaimWindow: 9_999 }))).toThrow(/floors/);
    expect(make(terms(), settings(d, { bond: 1_000_000n, liveness: 10_000, minClaimWindow: 10_000 }))).not.toThrow();
  });

  it("resolves inside [close, deadline], signed by the resolver key, changing only the outcome", () => {
    const m = marketRef(d);
    const close = m.datum.closeTime;
    expect(() => resolveMarketParts({ deployment: d, market: m, outcome: "YesWins", validFrom: close - 1, validUntil: T0 * 2 })).toThrow(/open until/);
    const p = resolveMarketParts({ deployment: d, market: m, outcome: "YesWins", validFrom: close, validUntil: T0 + 10_000_000 });
    expect(guards(p)).toEqual([KEY]);
    expect(spends(p)).toHaveLength(1);
    expect(decodeResolveRedeemer(redeemerJson(spends(p)[0]!, { market: 0 }))).toEqual({ outcome: "YesWins", outputIndex: 0 });
    const out = outputLabelled(p, "market");
    expect(out.output.address).toBe(m.utxo.output.address);
    expect(valueOfOutput(out)).toEqual({ lovelace: 3_000_000n, [d.scripts.market.hash + m.id]: 1n });
    expect(decodeMarketDatum(datumOf(out), 0)).toEqual({ ...m.datum, outcome: "YesWins" });
    expect(validityOf(p)).toMatchObject({ from: m.datum.closeTime, until: m.datum.resolveDeadline });

    expect(() => resolveMarketParts({ deployment: d, market: m, outcome: "NoWins", validFrom: m.datum.resolveDeadline, validUntil: T0 * 2 })).toThrow(/window/);
    expect(() => resolveMarketParts({ deployment: d, market: marketRef(d, { outcome: "NoWins" }), outcome: "YesWins", validFrom: close, validUntil: T0 * 2 })).toThrow(/already/);
    const scripted = marketRef(d, { resolver: { kind: "script", hash: OTHER_KEY } });
    expect(() => resolveMarketParts({ deployment: d, market: scripted, outcome: "Invalid", validFrom: close, validUntil: T0 * 2 })).toThrow(/script/);
  });

  it("tops up the market's lovelace when the resolved datum needs more", () => {
    const m = marketRef(d);
    const lean = { ...m, utxo: { ...m.utxo, output: { ...m.utxo.output, amount: [{ unit: "lovelace", quantity: "1000000" }, m.utxo.output.amount[1]!] } } };
    const out = outputLabelled(resolveMarketParts({ deployment: d, market: lean, outcome: "NoWins", validFrom: m.datum.closeTime, validUntil: T0 * 2 }), "market");
    expect(valueOfOutput(out).lovelace).toBeGreaterThan(1_000_000n);
  });
});

describe.runIf(bundled)("shares parts", () => {
  const d = deploy();
  const m = marketRef(d);
  const yes = shareUnit(d, "Yes", m.id);
  const no = shareUnit(d, "No", m.id);

  it("mints complete sets into a new vault before close", () => {
    const p = mintSetsParts({ deployment: d, market: m, settings: settings(d), sets: 3n, validUntil: T0 + 10_000_000 });
    expect(mintOf(p).policyId).toBe(d.scripts.shares.hash);
    expect(mintOf(p).assets).toEqual({ [`01${m.id}`]: "3", [`02${m.id}`]: "3" });
    const v = outputLabelled(p, "vault");
    expect(v.output.address).toBe(d.scripts.shares.address);
    expect(valueOfOutput(v)).toEqual({ lovelace: 6_000_000n });
    expect(decodeVaultDatum(datumOf(v))).toEqual({ market: m.id });
    expect(referenceInputs(p)).toEqual(["market", "settings"]);
    expect(validityOf(p)?.until).toBe(m.datum.closeTime);
    expect(() => mintSetsParts({ deployment: d, market: m, settings: settings(d, { paused: true }), sets: 1n, validUntil: T0 })).toThrow(/paused/);
    expect(() => mintSetsParts({ deployment: d, market: m, settings: settings(d), sets: 1n, validFrom: m.datum.closeTime, validUntil: T0 * 2 })).toThrow(/closed/);
  });

  it("locks token collateral next to the minimum lovelace", () => {
    const tm = marketRef(d, {}, TOKEN);
    const v = outputLabelled(mintSetsParts({ deployment: d, market: tm, settings: settings(d), sets: 4n, validUntil: T0 }), "vault");
    const value = valueOfOutput(v);
    expect(value[TOKEN_UNIT]).toBe(4000n);
    expect(value.lovelace).toBe(minVaultLovelace(d, tm, 4000n));
  });

  it("redeems winners net of the fee from the fewest vaults, the rest back in one vault", () => {
    const resolved = marketRef(d, { outcome: "YesWins" });
    const vaults = [vault(d, m.id, "61", { lovelace: 6_000_000n }), vault(d, m.id, "62", { lovelace: 20_000_000n })];
    const p = redeemParts({ deployment: d, market: resolved, vaults, yes: 5n, no: 0n, now: T0 });
    expect(mintOf(p).assets).toEqual({ [`01${m.id}`]: "-5" });
    expect(spends(p).map((s) => s.input.transaction_id)).toEqual(["62".repeat(32)]);
    // 20 ADA in, 10 ADA payout - 0.2 ADA fee out: 10.2 ADA stays.
    expect(valueOfOutput(outputLabelled(p, "vault"))).toEqual({ lovelace: 10_200_000n });
    expect(referenceInputs(p)).toEqual(["market"]);
    expect(validityOf(p)).toBeUndefined();
  });

  it("burns losing shares without touching the vaults", () => {
    const resolved = marketRef(d, { outcome: "YesWins" });
    const p = redeemParts({ deployment: d, market: resolved, vaults: [vault(d, m.id, "61", { lovelace: 6_000_000n })], yes: 0n, no: 10n, now: T0 });
    expect(mintOf(p).assets).toEqual({ [`02${m.id}`]: "-10" });
    expect(spends(p)).toHaveLength(0);
    expect(outputs(p)).toHaveLength(0);
  });

  it("merges vaults rather than leave a remainder below the minimum UTxO", () => {
    const resolved = marketRef(d, { outcome: "YesWins" });
    const vaults = [vault(d, m.id, "61", { lovelace: 10_000_000n }), vault(d, m.id, "62", { lovelace: 4_000_000n })];
    const p = redeemParts({ deployment: d, market: resolved, vaults, yes: 5n, no: 0n, now: T0 });
    expect(spends(p)).toHaveLength(2);
    expect(valueOfOutput(outputLabelled(p, "vault"))).toEqual({ lovelace: 4_200_000n });
    // With nothing to merge, the vault keeps its minimum and pays out a little less.
    const single = redeemParts({ deployment: d, market: resolved, vaults: [vaults[0]!], yes: 5n, no: 0n, now: T0 });
    expect(valueOfOutput(outputLabelled(single, "vault")).lovelace).toBe(minVaultLovelace(d, resolved, 0n));
  });

  it("settles an expired market as Invalid at exactly half a unit, no fee, after its deadline", () => {
    const vaults = [vault(d, m.id, "61", { lovelace: 20_000_000n })];
    expect(() => redeemParts({ deployment: d, market: m, vaults, yes: 1n, no: 0n, now: m.datum.resolveDeadline })).toThrow(/not settled/);
    const p = redeemParts({ deployment: d, market: m, vaults, yes: 6n, no: 4n, now: m.datum.resolveDeadline + 5 });
    // (6 + 4) × 1 ADA = 10 ADA refunded in full.
    expect(valueOfOutput(outputLabelled(p, "vault"))).toEqual({ lovelace: 10_000_000n });
    expect(validityOf(p)?.from).toBe(m.datum.resolveDeadline + 5);
    // Resolved Invalid: the same, with no validity bound needed.
    const invalid = marketRef(d, { outcome: "Invalid" });
    const q = redeemParts({ deployment: d, market: invalid, vaults, yes: 3n, no: 0n, now: T0 });
    expect(valueOfOutput(outputLabelled(q, "vault"))).toEqual({ lovelace: 17_000_000n });
    expect(validityOf(q)).toBeUndefined();
  });

  it("keeps a token vault's lovelace locked when releasing its collateral", () => {
    const tm = marketRef(d, { outcome: "NoWins" }, TOKEN);
    const vaults = [vault(d, tm.id, "61", { lovelace: 1_300_000n, [TOKEN_UNIT]: 5000n })];
    const p = redeemParts({ deployment: d, market: tm, vaults, yes: 0n, no: 5n, now: T0 });
    // 5000 payout, fee 100: 4900 out, 100 and every lovelace stay.
    expect(valueOfOutput(outputLabelled(p, "vault"))).toEqual({ lovelace: 1_300_000n, [TOKEN_UNIT]: 100n });
  });

  it("sweeps every vault to the market's own treasury after the claim deadline, tagged and complete", () => {
    // The market snapshotted another treasury than Settings holds now: the sweep follows the market.
    const snapshotTreasury = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
    const tm = marketRef(d, { outcome: "YesWins", treasury: snapshotTreasury }, TOKEN);
    const vaults = [
      vault(d, tm.id, "61", { lovelace: 1_300_000n, [TOKEN_UNIT]: 70n }),
      vault(d, tm.id, "62", { lovelace: 1_400_000n, [TOKEN_UNIT]: 30n }),
      vault(d, "99".repeat(28), "63", { lovelace: 9_000_000n }),
    ];
    expect(() => sweepParts({ deployment: d, market: tm, vaults, now: tm.datum.claimDeadline })).toThrow(/swept after/);
    const p = sweepParts({ deployment: d, market: tm, vaults, now: tm.datum.claimDeadline + 1 });
    expect(spends(p)).toHaveLength(2);
    expect(mintOf(p)).toBeUndefined();
    const out = outputLabelled(p, "sweep");
    expect(out.output.address).toBe(snapshotTreasury);
    expect(valueOfOutput(out)[TOKEN_UNIT]).toBe(100n);
    expect(valueOfOutput(out).lovelace).toBeGreaterThanOrEqual(2_700_000n);
    expect(decodeTreasuryTag(datumOf(out))).toEqual({ kind: "SweepOf", market: tm.id });
    expect(validityOf(p)?.from).toBe(tm.datum.claimDeadline + 1);
    expect(referenceInputs(p)).toEqual(["market"]);
  });

  void yes;
  void no;
});

describe.runIf(bundled)("book parts", () => {
  const d = deploy();
  const m = marketRef(d);
  const yes = shareUnit(d, "Yes", m.id);
  const no = shareUnit(d, "No", m.id);
  const base: OrderDatum = {
    owner: { kind: "key", hash: KEY },
    market: m.id,
    side: "Yes",
    kind: "Bid",
    collateral: LOVELACE,
    price: 1_000_000n,
    expires: T0 + 50_000,
    previous: null,
  };

  it("places a bid holding price × quantity plus its minimum UTxO, and an ask holding shares", () => {
    const bid = outputs(placeOrderParts({ deployment: d, market: m, owner: base.owner, side: "Yes", kind: "Bid", price: 1_000_000n, quantity: 5n, expires: base.expires }))[0]!;
    expect(bid.output.address).toBe(d.scripts.book.address);
    expect(decodeOrderDatum(datumOf(bid))).toEqual(base);
    const lovelace = valueOfOutput(bid).lovelace;
    expect(lovelace).toBeGreaterThan(5_000_000n + 1_000_000n);
    expect(lovelace).toBeLessThan(5_000_000n + 2_500_000n);

    const ask = outputs(placeOrderParts({ deployment: d, market: m, owner: base.owner, side: "No", kind: "Ask", price: 1_200_000n, quantity: 4n, expires: base.expires }))[0]!;
    expect(valueOfOutput(ask)[no]).toBe(4n);
    expect(decodeOrderDatum(datumOf(ask))).toMatchObject({ side: "No", kind: "Ask", price: 1_200_000n });
    // Without an expiry, an order expires at the market's close.
    const resting = outputs(placeOrderParts({ deployment: d, market: m, owner: base.owner, side: "Yes", kind: "Bid", price: 1_000_000n, quantity: 1n }))[0]!;
    expect(decodeOrderDatum(datumOf(resting)).expires).toBe(m.datum.closeTime);
  });

  it("fills part of an ask: shares out, at least price × quantity in, same terms, previous = itself", () => {
    const datum = { ...base, kind: "Ask" as const, price: 1_200_000n };
    const ask = order(d, datum, { lovelace: 1_500_000n, [yes]: 4n });
    const p = fillOrderParts({ deployment: d, market: m, order: ask, quantity: 3n, validUntil: T0 * 2 });
    const out = outputLabelled(p, "order");
    expect(out.output.address).toBe(d.scripts.book.address);
    expect(valueOfOutput(out)).toEqual({ lovelace: 1_500_000n + 3_600_000n, [yes]: 1n });
    expect(decodeOrderDatum(datumOf(out))).toEqual({ ...datum, previous: { txHash: "44".repeat(32), outputIndex: 1 } });
    expect(validityOf(p)?.until).toBe(datum.expires);
    expect(referenceInputs(p)).toEqual(["market"]);
    expect(() => fillOrderParts({ deployment: d, market: m, order: ask, quantity: 5n, validUntil: T0 })).toThrow(/holds 4 shares/);
  });

  it("fills only while the market is unresolved and before its resolve deadline", () => {
    const longLived = order(d, { ...base, kind: "Ask", expires: T0 * 2 }, { lovelace: 1_500_000n, [yes]: 4n });
    const p = fillOrderParts({ deployment: d, market: m, order: longLived, quantity: 1n, validUntil: T0 * 2 });
    expect(validityOf(p)?.until).toBe(m.datum.resolveDeadline);
    const resolved = marketRef(d, { outcome: "YesWins" });
    expect(() => fillOrderParts({ deployment: d, market: resolved, order: longLived, quantity: 1n, validUntil: T0 })).toThrow(/resolved/);
    const other = { ...m, id: "99".repeat(28) };
    expect(() => fillOrderParts({ deployment: d, market: other, order: longLived, quantity: 1n, validUntil: T0 })).toThrow(/not on this market/);
  });

  it("fills part of a bid: shares in, at most price × quantity out", () => {
    const bid = order(d, base, { lovelace: 7_000_000n });
    const out = outputLabelled(fillOrderParts({ deployment: d, market: m, order: bid, quantity: 2n, validUntil: T0 }), "order");
    expect(valueOfOutput(out)).toEqual({ lovelace: 5_000_000n, [yes]: 2n });
    expect(toOrderRef(d, bid)?.available).toBe(5n);
    // The bid cannot pay for 7 shares and keep its minimum UTxO.
    expect(() => fillOrderParts({ deployment: d, market: m, order: bid, quantity: 7n, validUntil: T0 })).toThrow(/minimum/);
  });

  it("only grows the lovelace of a token bid", () => {
    const datum = { ...base, collateral: TOKEN, price: 300n };
    const bid = order(d, datum, { lovelace: 1_200_000n, [TOKEN_UNIT]: 3000n });
    const tokenMarket = marketRef(d, {}, TOKEN);
    const value = valueOfOutput(outputLabelled(fillOrderParts({ deployment: d, market: tokenMarket, order: bid, quantity: 4n, validUntil: T0 }), "order"));
    expect(value[TOKEN_UNIT]).toBe(1800n);
    expect(value[yes]).toBe(4n);
    expect(value.lovelace).toBeGreaterThanOrEqual(1_200_000n);
    // Prices are quoted in the market's own collateral.
    expect(() => fillOrderParts({ deployment: d, market: m, order: bid, quantity: 4n, validUntil: T0 })).toThrow(/collateral/);
  });

  it("cancels with the owner's signature", () => {
    const p = cancelOrderParts({ deployment: d, order: order(d, base, { lovelace: 7_000_000n }) });
    expect(guards(p)).toEqual([KEY]);
    expect(spends(p)).toHaveLength(1);
    expect(outputs(p)).toHaveLength(0);
  });

  it("matches a YES bid and a NO bid by minting complete sets into both", () => {
    const yesBid = order(d, base, { lovelace: 7_000_000n }, "45");
    const noBid = order(d, { ...base, side: "No", price: 1_100_000n }, { lovelace: 7_000_000n }, "46");
    const p = matchBidsParts({ deployment: d, market: m, settings: settings(d), yesBid, noBid, quantity: 3n, validUntil: T0 * 2 });
    expect(mintOf(p).assets).toEqual({ [`01${m.id}`]: "3", [`02${m.id}`]: "3" });
    expect(valueOfOutput(outputLabelled(p, "yes-bid"))).toEqual({ lovelace: 4_000_000n, [yes]: 3n });
    expect(valueOfOutput(outputLabelled(p, "no-bid"))).toEqual({ lovelace: 3_700_000n, [no]: 3n });
    expect(valueOfOutput(outputLabelled(p, "vault"))).toEqual({ lovelace: 6_000_000n });
    expect(validityOf(p)?.until).toBe(base.expires);
    expect(referenceInputs(p)).toEqual(["market", "settings"]);

    const cheap = order(d, { ...base, side: "No", price: 900_000n }, { lovelace: 7_000_000n }, "47");
    expect(() => matchBidsParts({ deployment: d, market: m, settings: settings(d), yesBid, noBid: cheap, quantity: 1n, validUntil: T0 })).toThrow(/less than one unit/);
    expect(() => matchBidsParts({ deployment: d, market: m, settings: settings(d), yesBid: noBid, noBid: yesBid, quantity: 1n, validUntil: T0 })).toThrow(/Yes bid/);
  });
});
