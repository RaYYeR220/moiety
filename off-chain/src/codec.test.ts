import { type Data, deserializeDatum, mConStr0, mConStr1, serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { findValidator, hasBundledBlueprint, requireBlueprint, schemaErrors } from "./blueprint.js";
import {
  createMarketRedeemer,
  decodeCreateMarketRedeemer,
  decodeMarketDatum,
  decodeOrderDatum,
  decodeOrderSpend,
  decodeProtocolSettings,
  decodeResolveRedeemer,
  decodeSettleRedeemer,
  decodeTreasuryTag,
  decodeVaultDatum,
  decodeVaultSpend,
  LOVELACE,
  type MarketDatum,
  marketDatumToData,
  type OrderDatum,
  orderDatumToData,
  orderSpendRedeemer,
  type Outcome,
  type PlutusJson,
  type ProtocolParams,
  protocolSettingsToData,
  resolveRedeemer,
  settleRedeemer,
  type TreasuryTag,
  treasuryTagToData,
  vaultDatumToData,
  vaultSpendRedeemer,
} from "./codec.js";

// Every encoder is checked against the blueprint schema of the on-chain type
// it stands for, after a trip through CBOR, and every decoder must give the
// value back. Needs the bundled blueprint (the npm "pretest" hook bundles it).
const bundled = hasBundledBlueprint();

const H28 = "ab".repeat(28);
const H32 = "cd".repeat(32);
const TX = "ef".repeat(32);
const TREASURY = "addr_test1qz802khcl7upeh45j95gfvjnf4rhtdjr8lhl7hp05qqa38kddmvl82ze7t6epxqrnhplncfxearujs2j0p66qw9lqxfss8kx2e";
const TREASURY_ENTERPRISE = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

/** Encode, serialize to CBOR, deserialize back to Plutus JSON. */
const trip = (data: Data): PlutusJson => deserializeDatum<PlutusJson>(serializeData(data, "Mesh"));

const market = (outcome: Outcome | null, resolver: MarketDatum["resolver"]): MarketDatum => ({
  question: H32,
  collateral: LOVELACE,
  unit: 2_000_000n,
  closeTime: 1_796_928_693_000,
  resolveDeadline: 1_796_928_793_000,
  claimDeadline: 1_796_938_793_000,
  resolver,
  feeBps: 200,
  treasury: TREASURY,
  bond: 25_000_000n,
  liveness: 7_200_000,
  courtWindow: 259_200_000,
  outcome,
});

const order = (overrides: Partial<OrderDatum> = {}): OrderDatum => ({
  owner: { kind: "key", hash: H28 },
  market: H28,
  side: "Yes",
  kind: "Bid",
  collateral: LOVELACE,
  price: 1_100_000n,
  expires: 1_796_928_693_000,
  previous: null,
  ...overrides,
});

describe.runIf(bundled)("codec against the blueprint", () => {
  it("binds each validator purpose to the type the codec encodes", () => {
    const bp = requireBlueprint();
    const ref = (s?: { schema: { $ref?: string } }) => s?.schema.$ref?.split("/").pop()?.replaceAll("~1", "/");
    expect(ref(findValidator(bp, "market.mint").redeemer)).toBe("moiety/types/MarketMint");
    expect(ref(findValidator(bp, "market.spend").datum)).toBe("moiety/types/MarketDatum");
    expect(ref(findValidator(bp, "market.spend").redeemer)).toBe("moiety/types/MarketSpend");
    expect(ref(findValidator(bp, "shares.mint").redeemer)).toBe("moiety/types/SharesMint");
    expect(ref(findValidator(bp, "shares.spend").datum)).toBe("moiety/types/VaultDatum");
    expect(ref(findValidator(bp, "shares.spend").redeemer)).toBe("moiety/types/VaultSpend");
    expect(ref(findValidator(bp, "book.spend").datum)).toBe("moiety/types/OrderDatum");
    expect(ref(findValidator(bp, "book.spend").redeemer)).toBe("moiety/types/OrderSpend");
  });

  const markets: [string, MarketDatum][] = [
    ["open, key resolver", market(null, { kind: "key", hash: H28 })],
    ["YesWins, script resolver", market("YesWins", { kind: "script", hash: H28 })],
    ["NoWins", market("NoWins", { kind: "key", hash: H28 })],
    ["Invalid, token collateral", { ...market("Invalid", { kind: "key", hash: H28 }), collateral: { policy: H28, name: "74555344" } }],
  ];
  it.each(markets)("MarketDatum (%s) conforms and round-trips", (_, datum) => {
    const json = trip(marketDatumToData(datum));
    expect(schemaErrors("moiety/types/MarketDatum", json)).toEqual([]);
    expect(decodeMarketDatum(json, 0)).toEqual(datum);
    expect(decodeMarketDatum(serializeData(marketDatumToData(datum), "Mesh"), 0)).toEqual(datum);
  });

  const orders: [string, OrderDatum][] = [
    ["YES bid, fresh", order()],
    ["NO ask, filled", order({ side: "No", kind: "Ask", previous: { txHash: TX, outputIndex: 3 } })],
    ["script owner, token collateral", order({ owner: { kind: "script", hash: H28 }, collateral: { policy: H28, name: "" } })],
  ];
  it.each(orders)("OrderDatum (%s) conforms and round-trips", (_, datum) => {
    const json = trip(orderDatumToData(datum));
    expect(schemaErrors("moiety/types/OrderDatum", json)).toEqual([]);
    expect(decodeOrderDatum(json)).toEqual(datum);
  });

  it("VaultDatum conforms and round-trips", () => {
    const json = trip(vaultDatumToData({ market: H28 }));
    expect(schemaErrors("moiety/types/VaultDatum", json)).toEqual([]);
    expect(decodeVaultDatum(json)).toEqual({ market: H28 });
  });

  it("CreateMarket conforms and round-trips", () => {
    const r = { seed: { txHash: TX, outputIndex: 7 }, outputIndex: 1 };
    const json = trip(createMarketRedeemer(r));
    expect(schemaErrors("moiety/types/MarketMint", json)).toEqual([]);
    expect(decodeCreateMarketRedeemer(json)).toEqual(r);
  });

  it.each(["YesWins", "NoWins", "Invalid"] as Outcome[])("Resolve %s conforms and round-trips", (outcome) => {
    const json = trip(resolveRedeemer({ outcome, outputIndex: 0 }));
    expect(schemaErrors("moiety/types/MarketSpend", json)).toEqual([]);
    expect(decodeResolveRedeemer(json)).toEqual({ outcome, outputIndex: 0 });
  });

  it("Settle conforms and round-trips", () => {
    const markets = [H28, "ff".repeat(28)];
    const json = trip(settleRedeemer({ markets }));
    expect(schemaErrors("moiety/types/SharesMint", json)).toEqual([]);
    expect(decodeSettleRedeemer(json)).toEqual({ markets });
  });

  it("VaultSpend and OrderSpend conform and round-trip", () => {
    for (const r of ["Release", "Sweep"] as const) {
      expect(schemaErrors("moiety/types/VaultSpend", trip(vaultSpendRedeemer(r)))).toEqual([]);
      expect(decodeVaultSpend(trip(vaultSpendRedeemer(r)))).toBe(r);
    }
    for (const r of ["Fill", "Cancel"] as const) {
      expect(schemaErrors("moiety/types/OrderSpend", trip(orderSpendRedeemer(r)))).toEqual([]);
      expect(decodeOrderSpend(trip(orderSpendRedeemer(r)))).toBe(r);
    }
  });

  it("encodes constructor indices in declaration order", () => {
    expect(trip(vaultSpendRedeemer("Sweep"))).toMatchObject({ constructor: 1n, fields: [] });
    expect(trip(orderSpendRedeemer("Cancel"))).toMatchObject({ constructor: 1n, fields: [] });
    const r = trip(resolveRedeemer({ outcome: "Invalid", outputIndex: 2 })) as { fields: { constructor: bigint }[] };
    expect(r.fields[0]!.constructor).toBe(2n);
  });

  it("the schema check catches malformed data", () => {
    expect(schemaErrors("moiety/types/VaultDatum", mConStr0([H28, 1]))).not.toEqual([]);
    expect(schemaErrors("moiety/types/OrderSpend", mConStr0([5]))).not.toEqual([]);
    expect(schemaErrors("moiety/types/Outcome", mConStr0([]))).toEqual([]);
    expect(schemaErrors("moiety/types/Outcome", { alternative: 3, fields: [] })).not.toEqual([]);
    expect(schemaErrors("moiety/types/MarketDatum", mConStr1([]))).not.toEqual([]);
  });

  it("decoders refuse data of another type", () => {
    expect(() => decodeMarketDatum(trip(vaultDatumToData({ market: H28 })), 0)).toThrow();
    expect(() => decodeOrderDatum(trip(marketDatumToData(markets[0]![1])))).toThrow();
  });
});

// Types the validators read but the blueprint does not describe (Settings
// values and treasury tags): checked against types.ak by hand.
describe("codec, types outside the blueprint", () => {
  const params: ProtocolParams = {
    paused: true,
    feeBps: 150,
    creationFee: 5_000_000n,
    treasury: TREASURY,
    bond: 25_000_000n,
    liveness: 3_600_000,
    courtWindow: 259_200_000,
    minClaimWindow: 604_800_000,
  };

  it.each([TREASURY, TREASURY_ENTERPRISE])("ProtocolSettings round-trips (treasury %s)", (treasury) => {
    const value = { ...params, treasury };
    expect(decodeProtocolSettings(trip(protocolSettingsToData(value)), 0)).toEqual(value);
  });

  it("ProtocolSettings is a single-field record around ProtocolParams", () => {
    const json = trip(protocolSettingsToData(params)) as { constructor: bigint; fields: { constructor: bigint; fields: unknown[] }[] };
    expect(json.constructor).toBe(0n);
    expect(json.fields).toHaveLength(1);
    expect(json.fields[0]!.constructor).toBe(0n);
    expect(json.fields[0]!.fields).toHaveLength(8);
    // paused = True is Constr 1 []
    expect(json.fields[0]!.fields[0]).toMatchObject({ constructor: 1n, fields: [] });
  });

  it.each<TreasuryTag>([
    { kind: "CreationFee", market: H28 },
    { kind: "SweepOf", market: H28 },
    { kind: "ForfeitOf", assertion: H32 },
  ])("TreasuryTag %o round-trips with its constructor index", (tag) => {
    const json = trip(treasuryTagToData(tag)) as { constructor: bigint };
    expect(Number(json.constructor)).toBe(["CreationFee", "SweepOf", "ForfeitOf"].indexOf(tag.kind));
    expect(decodeTreasuryTag(json as PlutusJson)).toEqual(tag);
  });
});
