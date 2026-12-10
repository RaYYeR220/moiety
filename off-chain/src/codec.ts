import {
  type Data,
  deserializeDatum,
  mConStr,
  mConStr0,
  mConStr1,
  serializeAddressObj,
} from "@meshsdk/core";
import { addressToData, credentialToData } from "@contracts-library/meshjs";

// Typed encoders and decoders for every Moiety datum and redeemer. Encoders
// produce Mesh `Data` laid out exactly as the blueprint (blueprint/plutus.json)
// describes the Aiken types in on-chain/lib/moiety/types.ak; decoders read the
// JSON form `deserializeDatum` returns for an inline datum. The unit tests check
// every encoder against the blueprint schemas.
//
// Conventions: hashes, ids and asset names are lowercase hex; amounts are
// bigint; times are POSIX milliseconds (number); addresses are bech32.

/** A transaction output reference. */
export type OutRef = { txHash: string; outputIndex: number };

/** A key or script credential (same shape as the contracts-library one). */
export type Credential = { kind: "key"; hash: string } | { kind: "script"; hash: string };

/** An asset class. Lovelace is `{ policy: "", name: "" }`. */
export type AssetClass = { policy: string; name: string };

/** The lovelace asset class. */
export const LOVELACE: AssetClass = { policy: "", name: "" };

export type Side = "Yes" | "No";
export type Outcome = "YesWins" | "NoWins" | "Invalid";
export type OrderKind = "Bid" | "Ask";

/**
 * `MarketDatum`: the terms of a market and, once, its outcome. `feeBps`,
 * `treasury`, `bond`, `liveness` and `courtWindow` are snapshots of Settings
 * taken at creation.
 */
export type MarketDatum = {
  /** blake2b-256 of the canonical question document (32 bytes, hex). */
  question: string;
  collateral: AssetClass;
  /** Collateral base units paid per winning share; even. */
  unit: bigint;
  closeTime: number;
  resolveDeadline: number;
  claimDeadline: number;
  resolver: Credential;
  feeBps: number;
  /** Receives this market's sweeps and forfeited bonds; bech32. */
  treasury: string;
  /** The exact assertion and dispute bond, lovelace. */
  bond: bigint;
  /** POSIX ms an undisputed assertion waits. */
  liveness: number;
  /** POSIX ms reserved after liveness for a court. */
  courtWindow: number;
  outcome: Outcome | null;
};

/** The market fields copied from Settings at creation (the rest its creator chooses). */
export const SNAPSHOT_FIELDS = ["feeBps", "treasury", "bond", "liveness", "courtWindow"] as const;
export type MarketSnapshot = Pick<MarketDatum, (typeof SNAPSHOT_FIELDS)[number]>;

/** The Settings values a new market snapshots. */
export const marketSnapshot = (p: ProtocolParams): MarketSnapshot => ({
  feeBps: p.feeBps,
  treasury: p.treasury,
  bond: p.bond,
  liveness: p.liveness,
  courtWindow: p.courtWindow,
});

/** `OrderDatum`: a resting limit order on the book. */
export type OrderDatum = {
  owner: Credential;
  market: string;
  side: Side;
  kind: OrderKind;
  collateral: AssetClass;
  /** Collateral base units per share. */
  price: bigint;
  expires: number;
  previous: OutRef | null;
};

/** `VaultDatum`: tags a collateral vault with its market. */
export type VaultDatum = { market: string };

/** `ProtocolParams`, the value held in the Settings UTxO. */
export type ProtocolParams = {
  /** Blocks new markets and new shares; never exits or resolution. */
  paused: boolean;
  /** Fee on winning payouts, basis points (at most 1000). */
  feeBps: number;
  /** Lovelace paid to the treasury for every new market. */
  creationFee: bigint;
  /** Treasury address, bech32. */
  treasury: string;
  /** The exact assertion and dispute bond, lovelace. */
  bond: bigint;
  /** POSIX ms an undisputed assertion waits before it finalizes. */
  liveness: number;
  /** POSIX ms a court needs to rule. */
  courtWindow: number;
  /** Shortest gap between a market's resolve and claim deadlines, POSIX ms. */
  minClaimWindow: number;
};

/**
 * Floors every new market enforces on the parameters it snapshots (the market
 * validator's `min_bond`, `min_liveness`, `min_claim_window`).
 */
export const PARAM_FLOORS = { bond: 1_000_000n, liveness: 10_000, minClaimWindow: 10_000 } as const;

/** `TreasuryTag`, the inline datum of every payment to the treasury. */
export type TreasuryTag =
  | { kind: "CreationFee"; market: string }
  | { kind: "SweepOf"; market: string }
  | { kind: "ForfeitOf"; assertion: string };

/** `MarketMint` (market minting redeemer). */
export type CreateMarketRedeemer = { seed: OutRef; outputIndex: number };
/** `MarketSpend` (market spending redeemer). */
export type ResolveRedeemer = { outcome: Outcome; outputIndex: number };
/** `SharesMint` (shares minting redeemer). */
export type SettleRedeemer = { markets: string[] };
/** `VaultSpend` (vault spending redeemer). */
export type VaultSpend = "Release" | "Sweep";
/** `OrderSpend` (book spending redeemer). */
export type OrderSpend = "Fill" | "Cancel";

const SIDES: readonly Side[] = ["Yes", "No"];
const OUTCOMES: readonly Outcome[] = ["YesWins", "NoWins", "Invalid"];
const ORDER_KINDS: readonly OrderKind[] = ["Bid", "Ask"];
const VAULT_SPENDS: readonly VaultSpend[] = ["Release", "Sweep"];
const ORDER_SPENDS: readonly OrderSpend[] = ["Fill", "Cancel"];
const TREASURY_TAGS = ["CreationFee", "SweepOf", "ForfeitOf"] as const;

// ---------------------------------------------------------------- encoders

const enumToData = <T>(values: readonly T[], value: T): Data => {
  const index = values.indexOf(value);
  if (index < 0) throw new Error(`Unknown constructor ${String(value)}`);
  return mConStr(index, []);
};

const optionToData = <T>(value: T | null, wrap: (v: T) => Data): Data =>
  value === null ? mConStr1([]) : mConStr0([wrap(value)]);

const boolToData = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));

export const outRefToData = (ref: OutRef): Data => mConStr0([ref.txHash, ref.outputIndex]);
export const assetClassToData = (a: AssetClass): Data => mConStr0([a.policy, a.name]);
export const sideToData = (side: Side): Data => enumToData(SIDES, side);
export const outcomeToData = (outcome: Outcome): Data => enumToData(OUTCOMES, outcome);
export const orderKindToData = (kind: OrderKind): Data => enumToData(ORDER_KINDS, kind);
export { addressToData, credentialToData };

export function marketDatumToData(d: MarketDatum): Data {
  return mConStr0([
    d.question,
    assetClassToData(d.collateral),
    d.unit,
    d.closeTime,
    d.resolveDeadline,
    d.claimDeadline,
    credentialToData(d.resolver),
    d.feeBps,
    addressToData(d.treasury),
    d.bond,
    d.liveness,
    d.courtWindow,
    optionToData(d.outcome, outcomeToData),
  ]);
}

export function orderDatumToData(d: OrderDatum): Data {
  return mConStr0([
    credentialToData(d.owner),
    d.market,
    sideToData(d.side),
    orderKindToData(d.kind),
    assetClassToData(d.collateral),
    d.price,
    d.expires,
    optionToData(d.previous, outRefToData),
  ]);
}

export const vaultDatumToData = (d: VaultDatum): Data => mConStr0([d.market]);

export function protocolParamsToData(p: ProtocolParams): Data {
  return mConStr0([
    boolToData(p.paused),
    p.feeBps,
    p.creationFee,
    addressToData(p.treasury),
    p.bond,
    p.liveness,
    p.courtWindow,
    p.minClaimWindow,
  ]);
}

/**
 * `ProtocolSettings { params }`: the single-field record the Settings UTxO's
 * `current` value holds (`settings_typed` only accepts `Constr 0 [_]`).
 */
export const protocolSettingsToData = (p: ProtocolParams): Data =>
  mConStr0([protocolParamsToData(p)]);

export function treasuryTagToData(tag: TreasuryTag): Data {
  const index = TREASURY_TAGS.indexOf(tag.kind);
  return mConStr(index, [tag.kind === "ForfeitOf" ? tag.assertion : tag.market]);
}

export const createMarketRedeemer = (r: CreateMarketRedeemer): Data =>
  mConStr0([outRefToData(r.seed), r.outputIndex]);
export const resolveRedeemer = (r: ResolveRedeemer): Data =>
  mConStr0([outcomeToData(r.outcome), r.outputIndex]);
export const settleRedeemer = (r: SettleRedeemer): Data => mConStr0([r.markets]);
export const vaultSpendRedeemer = (r: VaultSpend): Data => enumToData(VAULT_SPENDS, r);
export const orderSpendRedeemer = (r: OrderSpend): Data => enumToData(ORDER_SPENDS, r);

// ---------------------------------------------------------------- decoders

/** Plutus data in the JSON form `deserializeDatum` returns. */
export type PlutusJson =
  | { constructor: number | bigint; fields: PlutusJson[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

/** Inline datum CBOR (hex) or its decoded JSON. */
export type DatumInput = string | PlutusJson;

const toJson = (input: DatumInput): PlutusJson =>
  typeof input === "string" ? deserializeDatum<PlutusJson>(input) : input;

function constr(value: PlutusJson, arity?: number): { index: number; fields: PlutusJson[] } {
  if (typeof value !== "object" || value === null || !("fields" in value)) {
    throw new Error("Expected a constructor");
  }
  const index = Number(value.constructor);
  if (arity !== undefined && value.fields.length !== arity) {
    throw new Error(`Expected ${arity} fields, got ${value.fields.length}`);
  }
  return { index, fields: value.fields };
}

function bytes(value: PlutusJson | undefined): string {
  if (value === undefined || !("bytes" in value)) throw new Error("Expected bytes");
  return value.bytes;
}

function int(value: PlutusJson | undefined): bigint {
  if (value === undefined || !("int" in value)) throw new Error("Expected an integer");
  return BigInt(value.int);
}

function num(value: PlutusJson | undefined): number {
  const n = int(value);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new Error("Integer out of the safe range");
  }
  return Number(n);
}

function list(value: PlutusJson | undefined): PlutusJson[] {
  if (value === undefined || !("list" in value)) throw new Error("Expected a list");
  return value.list;
}

function enumFrom<T>(values: readonly T[], value: PlutusJson | undefined): T {
  if (value === undefined) throw new Error("Missing constructor");
  const { index } = constr(value, 0);
  const result = values[index];
  if (result === undefined) throw new Error(`Unknown constructor index ${index}`);
  return result;
}

function option<T>(value: PlutusJson | undefined, read: (v: PlutusJson) => T): T | null {
  if (value === undefined) throw new Error("Missing option");
  const { index, fields } = constr(value);
  if (index === 1 && fields.length === 0) return null;
  if (index === 0 && fields.length === 1) return read(fields[0]!);
  throw new Error("Malformed Option");
}

function boolFrom(value: PlutusJson | undefined): boolean {
  if (value === undefined) throw new Error("Missing Bool");
  const { index } = constr(value, 0);
  if (index > 1) throw new Error("Malformed Bool");
  return index === 1;
}

export function decodeOutRef(value: PlutusJson): OutRef {
  const { fields } = constr(value, 2);
  return { txHash: bytes(fields[0]), outputIndex: num(fields[1]) };
}

export function decodeCredential(value: PlutusJson): Credential {
  const { index, fields } = constr(value, 1);
  const hash = bytes(fields[0]);
  if (index === 0) return { kind: "key", hash };
  if (index === 1) return { kind: "script", hash };
  throw new Error("Malformed Credential");
}

export function decodeAssetClass(value: PlutusJson): AssetClass {
  const { fields } = constr(value, 2);
  return { policy: bytes(fields[0]), name: bytes(fields[1]) };
}

export const decodeSide = (value: PlutusJson): Side => enumFrom(SIDES, value);
export const decodeOutcome = (value: PlutusJson): Outcome => enumFrom(OUTCOMES, value);

/** A Plutus `Address` as bech32 on the given network. */
export function decodeAddress(value: PlutusJson, networkId: number): string {
  constr(value, 2);
  // serializeAddressObj reads the JSON form; it accepts bigint indices.
  return serializeAddressObj(value as never, networkId);
}

/** Decode a market datum; `networkId` renders its treasury address. */
export function decodeMarketDatum(input: DatumInput, networkId: number): MarketDatum {
  const { fields } = constr(toJson(input), 13);
  return {
    question: bytes(fields[0]),
    collateral: decodeAssetClass(fields[1]!),
    unit: int(fields[2]),
    closeTime: num(fields[3]),
    resolveDeadline: num(fields[4]),
    claimDeadline: num(fields[5]),
    resolver: decodeCredential(fields[6]!),
    feeBps: num(fields[7]),
    treasury: decodeAddress(fields[8]!, networkId),
    bond: int(fields[9]),
    liveness: num(fields[10]),
    courtWindow: num(fields[11]),
    outcome: option(fields[12], decodeOutcome),
  };
}

export function decodeOrderDatum(input: DatumInput): OrderDatum {
  const { fields } = constr(toJson(input), 8);
  return {
    owner: decodeCredential(fields[0]!),
    market: bytes(fields[1]),
    side: decodeSide(fields[2]!),
    kind: enumFrom(ORDER_KINDS, fields[3]),
    collateral: decodeAssetClass(fields[4]!),
    price: int(fields[5]),
    expires: num(fields[6]),
    previous: option(fields[7], decodeOutRef),
  };
}

export function decodeVaultDatum(input: DatumInput): VaultDatum {
  const { fields } = constr(toJson(input), 1);
  return { market: bytes(fields[0]) };
}

export function decodeProtocolParams(input: DatumInput, networkId: number): ProtocolParams {
  const { fields } = constr(toJson(input), 8);
  return {
    paused: boolFrom(fields[0]),
    feeBps: num(fields[1]),
    creationFee: int(fields[2]),
    treasury: decodeAddress(fields[3]!, networkId),
    bond: int(fields[4]),
    liveness: num(fields[5]),
    courtWindow: num(fields[6]),
    minClaimWindow: num(fields[7]),
  };
}

/** `ProtocolSettings { params }` → its params. */
export function decodeProtocolSettings(input: DatumInput, networkId: number): ProtocolParams {
  const { fields } = constr(toJson(input), 1);
  return decodeProtocolParams(fields[0]!, networkId);
}

export function decodeTreasuryTag(input: DatumInput): TreasuryTag {
  const { index, fields } = constr(toJson(input), 1);
  const value = bytes(fields[0]);
  const kind = TREASURY_TAGS[index];
  if (kind === undefined) throw new Error("Malformed TreasuryTag");
  return kind === "ForfeitOf" ? { kind, assertion: value } : { kind, market: value };
}

export function decodeCreateMarketRedeemer(input: DatumInput): CreateMarketRedeemer {
  const { fields } = constr(toJson(input), 2);
  return { seed: decodeOutRef(fields[0]!), outputIndex: num(fields[1]) };
}

export function decodeResolveRedeemer(input: DatumInput): ResolveRedeemer {
  const { fields } = constr(toJson(input), 2);
  return { outcome: decodeOutcome(fields[0]!), outputIndex: num(fields[1]) };
}

export function decodeSettleRedeemer(input: DatumInput): SettleRedeemer {
  const { fields } = constr(toJson(input), 1);
  return { markets: list(fields[0]).map(bytes) };
}

export const decodeVaultSpend = (input: DatumInput): VaultSpend =>
  enumFrom(VAULT_SPENDS, toJson(input));
export const decodeOrderSpend = (input: DatumInput): OrderSpend =>
  enumFrom(ORDER_SPENDS, toJson(input));

/** Decode without throwing: `null` for data of another shape. */
export function tryDecode<T>(decode: (input: DatumInput) => T, input: DatumInput | undefined): T | null {
  if (input === undefined) return null;
  try {
    return decode(input);
  } catch {
    return null;
  }
}
