import { type Data, deserializeDatum, mConStr, mConStr0, mConStr1 } from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";

import {
  decodeAddress,
  decodeOutcome,
  decodeOutRef,
  type DatumInput,
  type OutRef,
  type Outcome,
  outcomeToData,
  outRefToData,
  type PlutusJson,
} from "./codec.js";

// Codec of the optimistic resolver's types (on-chain/lib/moiety/types.ak:
// AssertionDatum, AssertionStatus, ResolverMint, AssertionSpend,
// CourtEffects). Kept apart from codec.ts so a change to the resolver's types
// touches this file only. Browser-safe.

/** Where an assertion stands. */
export type AssertionStatus =
  | { kind: "Pending" }
  | {
      kind: "Disputed";
      /** bech32. */
      disputer: string;
      /** POSIX ms, the upper bound of the disputing transaction. */
      disputedAt: number;
      /** The DAO poll (proposal NFT name) judging the dispute, once bound. */
      court: string | null;
    };

/** `AssertionDatum`: a claim about a market's outcome, backed by a bond. */
export type AssertionDatum = {
  market: string;
  outcome: Outcome;
  /** bech32. */
  proposer: string;
  /** Lovelace: the market's bond. */
  bond: bigint;
  assertedAt: number;
  livenessEnd: number;
  status: AssertionStatus;
};

/** `ResolverMint`. */
export type ResolverMint = { kind: "Assert"; seed: OutRef; outputIndex: number } | { kind: "Retire" };

/** `AssertionSpend`. */
export type AssertionSpend =
  | { kind: "Dispute"; outputIndex: number }
  | { kind: "BindCourt"; proposal: string; outputIndex: number }
  | { kind: "Finalize" }
  | { kind: "Rule" }
  | { kind: "Withdraw" };

/** `CourtEffects`: the three court ruling scripts, by ruling. */
export type CourtEffects = { yesWins: string; noWins: string; invalid: string };

const optionData = (value: Data | null): Data => (value === null ? mConStr1([]) : mConStr0([value]));

export function assertionStatusToData(s: AssertionStatus): Data {
  if (s.kind === "Pending") return mConStr0([]);
  return mConStr1([addressToData(s.disputer), s.disputedAt, optionData(s.court)]);
}

export function assertionDatumToData(d: AssertionDatum): Data {
  return mConStr0([
    d.market,
    outcomeToData(d.outcome),
    addressToData(d.proposer),
    d.bond,
    d.assertedAt,
    d.livenessEnd,
    assertionStatusToData(d.status),
  ]);
}

export function resolverMintToData(r: ResolverMint): Data {
  return r.kind === "Assert" ? mConStr0([outRefToData(r.seed), r.outputIndex]) : mConStr1([]);
}

export function assertionSpendToData(r: AssertionSpend): Data {
  switch (r.kind) {
    case "Dispute":
      return mConStr(0, [r.outputIndex]);
    case "BindCourt":
      return mConStr(1, [r.proposal, r.outputIndex]);
    case "Finalize":
      return mConStr(2, []);
    case "Rule":
      return mConStr(3, []);
    case "Withdraw":
      return mConStr(4, []);
  }
}

export const courtEffectsToData = (c: CourtEffects): Data => mConStr0([c.yesWins, c.noWins, c.invalid]);

/** The tag every bond payout of an assertion carries: its own out ref. */
export const assertionTagToData = (ref: OutRef): Data => outRefToData(ref);

// ---------------------------------------------------------------- decoders

type Constr = { constructor: number | bigint; fields: PlutusJson[] };
const json = (input: DatumInput): PlutusJson =>
  typeof input === "string" ? deserializeDatum<PlutusJson>(input) : input;
function constr(value: PlutusJson | undefined, arity?: number): { index: number; fields: PlutusJson[] } {
  if (value === undefined || !Object.hasOwn(value, "fields")) throw new Error("Expected a constructor");
  const c = value as Constr;
  if (arity !== undefined && c.fields.length !== arity) throw new Error(`Expected ${arity} fields`);
  return { index: Number(c.constructor), fields: c.fields };
}
function bytes(value: PlutusJson | undefined): string {
  if (value === undefined || !("bytes" in value)) throw new Error("Expected bytes");
  return value.bytes;
}
function num(value: PlutusJson | undefined): number {
  if (value === undefined || !("int" in value)) throw new Error("Expected an integer");
  return Number(value.int);
}
function big(value: PlutusJson | undefined): bigint {
  if (value === undefined || !("int" in value)) throw new Error("Expected an integer");
  return BigInt(value.int);
}

export function decodeAssertionStatus(value: PlutusJson, networkId: number): AssertionStatus {
  const { index, fields } = constr(value);
  if (index === 0 && fields.length === 0) return { kind: "Pending" };
  if (index !== 1 || fields.length !== 3) throw new Error("Malformed AssertionStatus");
  const court = constr(fields[2]);
  return {
    kind: "Disputed",
    disputer: decodeAddress(fields[0]!, networkId),
    disputedAt: num(fields[1]),
    court: court.index === 0 ? bytes(court.fields[0]) : null,
  };
}

/** Decode an assertion datum; `networkId` renders its addresses. */
export function decodeAssertionDatum(input: DatumInput, networkId: number): AssertionDatum {
  const { fields } = constr(json(input), 7);
  return {
    market: bytes(fields[0]),
    outcome: decodeOutcome(fields[1]!),
    proposer: decodeAddress(fields[2]!, networkId),
    bond: big(fields[3]),
    assertedAt: num(fields[4]),
    livenessEnd: num(fields[5]),
    status: decodeAssertionStatus(fields[6]!, networkId),
  };
}

export function decodeResolverMint(input: DatumInput): ResolverMint {
  const { index, fields } = constr(json(input));
  if (index === 0) return { kind: "Assert", seed: decodeOutRef(fields[0]!), outputIndex: num(fields[1]) };
  if (index === 1) return { kind: "Retire" };
  throw new Error("Malformed ResolverMint");
}

export function decodeAssertionSpend(input: DatumInput): AssertionSpend {
  const { index, fields } = constr(json(input));
  switch (index) {
    case 0:
      return { kind: "Dispute", outputIndex: num(fields[0]) };
    case 1:
      return { kind: "BindCourt", proposal: bytes(fields[0]), outputIndex: num(fields[1]) };
    case 2:
      return { kind: "Finalize" };
    case 3:
      return { kind: "Rule" };
    case 4:
      return { kind: "Withdraw" };
    default:
      throw new Error("Malformed AssertionSpend");
  }
}

export function decodeCourtEffects(input: DatumInput): CourtEffects {
  const { fields } = constr(json(input), 3);
  return { yesWins: bytes(fields[0]), noWins: bytes(fields[1]), invalid: bytes(fields[2]) };
}
