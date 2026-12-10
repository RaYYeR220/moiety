import {
  deserializeDatum,
  mConStr0,
  type OutputPart,
  type PartEntry,
  serializeData,
  type TxPart,
  type UTxO,
} from "@meshsdk/core";
import {
  nftNameFromRef,
  type ProposalDatum,
  proposalDatumToData,
  stakePositionDatumToData,
  voteDatumToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type AssertionDatum,
  assertionDatumToData,
  assertionSpendToData,
  courtEffectsToData,
  decodeAssertionDatum,
  decodeAssertionSpend,
  decodeResolverMint,
  resolverMintToData,
} from "./assertion.js";
import { hasBundledBlueprint, schemaErrors } from "./blueprint.js";
import { flattenParts } from "./chain.js";
import {
  decodeMarketDatum,
  decodeTreasuryTag,
  LOVELACE,
  type MarketDatum,
  marketDatumToData,
  type PlutusJson,
} from "./codec.js";
import {
  closePollParts,
  courtFor,
  type DaoConfig,
  decodeProposalDatum,
  decodeStakePositionDatum,
  decodeVoteDatum,
  demoCourtToken,
  lockForCreate,
  openSeatParts,
  planResolution,
  pollWinner,
  preferReferenceScripts,
  publishResolutionScriptsParts,
  resolutionScripts,
  SEAT_PRUNE_THRESHOLD,
  seatDepositParts,
  seatSeedParts,
  type StakeRef,
  votePollParts,
  withResolutionReferences,
  withSeat,
} from "./dao.js";
import { type Deployment, planDeployment } from "./deployment.js";
import { marketIdFromSeed, type MarketRef } from "./market.js";
import {
  type AssertionRef,
  assertParts,
  disputeParts,
  finalizeParts,
  ruleParts,
  withdrawAssertionParts,
} from "./resolver.js";

// The resolver and its court, offline: codec against the blueprint, script
// derivation, and the shape of every parts builder. Needs the bundled blueprint.
const bundled = hasBundledBlueprint();

const TX = (b: string) => b.repeat(32);
const KEY = "ab".repeat(28);
const ALICE = "addr_test1qz802khcl7upeh45j95gfvjnf4rhtdjr8lhl7hp05qqa38kddmvl82ze7t6epxqrnhplncfxearujs2j0p66qw9lqxfss8kx2e";
const BOB = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const TREASURY = "addr_test1wpfdc02rkmfyvh5kzzwwwk4kr2l9a8qa3g7feehl3ga022qez7f2d";
const T0 = 2_000_000_000_000;
const BOND = 10_000_000n;
const CONFIG: DaoConfig = {
  thresholds: { create: 100n, cosign: 1n, accept: 100n, vote: 1n, execute: 500n },
  timings: { draftLength: 20_000, votingLength: 20_000, tallyLength: 20_000 },
};

function deploy(marketSeed = 0): Deployment {
  const base = planDeployment({ seedUtxo: { txHash: TX("00"), outputIndex: marketSeed }, authKeyHash: KEY, applyDelay: 0 }, "preview", 0);
  return planResolution(base, {
    daoSettings: { seedUtxo: { txHash: TX("0d"), outputIndex: 0 }, authKeyHash: KEY, applyDelay: 0 },
    token: demoCourtToken({ adminKeyHash: KEY, lockSlot: 100_000, mintableUntil: T0 }),
    config: CONFIG,
  });
}

const utxo = (txByte: string, index: number, address: string, value: Record<string, bigint>, datum?: string): UTxO => ({
  input: { txHash: TX(txByte), outputIndex: index },
  output: {
    address,
    amount: Object.entries(value).map(([unit, q]) => ({ unit, quantity: q.toString() })),
    ...(datum ? { plutusData: datum } : {}),
  },
});

function market(d: Deployment, overrides: Partial<MarketDatum> = {}): MarketRef {
  const datum: MarketDatum = {
    question: "77".repeat(32),
    collateral: LOVELACE,
    unit: 2_000_000n,
    closeTime: T0,
    resolveDeadline: T0 + 200_000,
    claimDeadline: T0 + 300_000,
    resolver: { kind: "script", hash: d.resolver!.hash },
    feeBps: 200,
    treasury: TREASURY,
    bond: BOND,
    liveness: 20_000,
    courtWindow: 90_000,
    outcome: null,
    ...overrides,
  };
  const id = "11".repeat(28);
  return {
    id,
    datum,
    utxo: utxo("22", 0, d.scripts.market.address, { lovelace: 3_000_000n, [d.scripts.market.hash + id]: 1n }, serializeData(marketDatumToData(datum), "Mesh")),
  };
}

function assertion(d: Deployment, datum: Partial<AssertionDatum> = {}, held = BOND): AssertionRef {
  const full: AssertionDatum = {
    market: "11".repeat(28),
    outcome: "YesWins",
    proposer: ALICE,
    bond: BOND,
    assertedAt: T0 + 10_000,
    livenessEnd: T0 + 30_000,
    status: { kind: "Pending" },
    ...datum,
  };
  const id = "a5".repeat(28);
  const u = utxo("a1", 0, d.resolver!.address, { lovelace: held, [d.resolver!.hash + id]: 1n }, serializeData(assertionDatumToData(full), "Mesh"));
  return { id, utxo: u, ref: { txHash: TX("a1"), outputIndex: 0 }, datum: full, held };
}

const disputed = (court = "cc".repeat(32)): AssertionDatum["status"] => ({ kind: "Disputed", disputer: BOB, disputedAt: T0 + 20_000, court });

/** A stake position: the court seat (owned by the resolver) or a key's own. */
function stakeAt(d: Deployment, owner: "seat" | "key", stake = 100n, locks: StakeRef["datum"]["locks"] = []): StakeRef {
  const datum: StakeRef["datum"] = {
    owner: owner === "seat" ? { kind: "script", hash: d.resolver!.hash } : { kind: "key", hash: KEY },
    delegatee: null,
    locks,
  };
  const name = "dd".repeat(32);
  const value = { lovelace: 10_000_000n, [d.dao!.stake.hash + name]: 1n, [d.dao!.token.policy + d.dao!.token.name]: stake };
  return { name, stake, datum, utxo: utxo("5b", 1, d.dao!.stake.address, value, serializeData(stakePositionDatumToData(datum), "Mesh")) };
}

// ---- part inspection
const parts = (e: PartEntry[]) => flattenParts(e);
const outputs = (e: PartEntry[]) => parts(e).filter((p): p is OutputPart => p.kind === "output");
const labelled = (e: PartEntry[], label: string) => {
  const found = parts(e).find((p) => p.label === label);
  if (!found) throw new Error(`no part ${label}`);
  return found;
};
const out = (e: PartEntry[], label: string) => labelled(e, label) as OutputPart;
function valueOf(part: OutputPart): Record<string, bigint> {
  const amount = part.output.amount as { coin?: string; multiasset?: Record<string, Record<string, string>> | null };
  const v: Record<string, bigint> = { lovelace: BigInt(amount.coin ?? "0") };
  for (const [policy, names] of Object.entries(amount.multiasset ?? {})) for (const [n, q] of Object.entries(names)) v[policy + n] = BigInt(q);
  return v;
}
const datumHex = (part: OutputPart) => (part.output.plutus_data as unknown as { value: { hex: string } }).value.hex;
const mints = (e: PartEntry[]) => parts(e).filter((p) => p.kind === "mint") as Extract<TxPart, { kind: "mint" }>[];
const refInputs = (e: PartEntry[]) => parts(e).filter((p) => p.kind === "referenceInput").map((p) => p.label ?? (p as { input: { transaction_id: string } }).input.transaction_id);
const validityOf = (e: PartEntry[]) => parts(e).find((p) => p.kind === "validity") as { from?: number; until?: number } | undefined;
const withdrawals = (e: PartEntry[]) => parts(e).filter((p) => p.kind === "withdrawal");
function redeemer(part: TxPart, outputIndex: Record<string, number> = {}): PlutusJson {
  const data = (part as { witness: { redeemer: { data: { type: string; build?: (c: unknown) => unknown } } } }).witness.redeemer.data;
  const value =
    data.type === "deferred" ? data.build!({ output: (l: string) => outputIndex[l] ?? 0 }) : null;
  if (value === null) return deserializeDatum<PlutusJson>((data as unknown as { hex: string }).hex);
  return deserializeDatum<PlutusJson>(serializeData(value as never, "Mesh"));
}
const trip = (data: Parameters<typeof serializeData>[0]) => deserializeDatum<PlutusJson>(serializeData(data, "Mesh"));

describe.runIf(bundled)("resolver codec against the blueprint", () => {
  it.each<[string, AssertionDatum["status"]]>([
    ["pending", { kind: "Pending" }],
    ["disputed", disputed("cc".repeat(32))],
  ])("AssertionDatum (%s) conforms and round-trips", (_, status) => {
    const datum: AssertionDatum = { market: "11".repeat(28), outcome: "NoWins", proposer: ALICE, bond: BOND, assertedAt: T0, livenessEnd: T0 + 1, status };
    const json = trip(assertionDatumToData(datum));
    expect(schemaErrors("moiety/types/AssertionDatum", json)).toEqual([]);
    expect(decodeAssertionDatum(json, 0)).toEqual(datum);
  });

  it("ResolverMint, AssertionSpend and CourtEffects conform and round-trip", () => {
    const mintsCases = [{ kind: "Assert" as const, seed: { txHash: TX("ef"), outputIndex: 3 }, outputIndex: 1 }, { kind: "Retire" as const }];
    for (const r of mintsCases) {
      expect(schemaErrors("moiety/types/ResolverMint", trip(resolverMintToData(r)))).toEqual([]);
      expect(decodeResolverMint(trip(resolverMintToData(r)))).toEqual(r);
    }
    const spends = [
      { kind: "Dispute" as const, proposal: "cc".repeat(32), outputIndex: 2 },
      { kind: "OpenSeat" as const },
      { kind: "Finalize" as const },
      { kind: "Rule" as const },
      { kind: "Withdraw" as const },
    ];
    for (const r of spends) {
      expect(schemaErrors("moiety/types/AssertionSpend", trip(assertionSpendToData(r)))).toEqual([]);
      expect(decodeAssertionSpend(trip(assertionSpendToData(r)))).toEqual(r);
    }
    expect(schemaErrors("moiety/types/CourtEffects", trip(courtEffectsToData({ yesWins: KEY, noWins: KEY, invalid: KEY })))).toEqual([]);
  });
});

describe.runIf(bundled)("court and resolver derivation", () => {
  const d = deploy();

  it("derives a DAO, three distinct court scripts and the resolver along the parameter chain", () => {
    const hashes = [d.dao!.stake, d.dao!.proposal, d.dao!.vote, d.court!.yesWins, d.court!.noWins, d.court!.invalid, d.resolver!].map((s) => s.hash);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{56}$/);
    expect(new Set(hashes).size).toBe(7);
    // The resolver is bound to this deployment's market policy.
    expect(deploy(1).resolver!.hash).not.toBe(d.resolver!.hash);
    expect(deploy(1).court!.noWins.hash).toBe(d.court!.noWins.hash);
    expect(d.dao!.token.label).toMatch(/Demo court token/);
    expect(d.dao!.token.script).toEqual({ type: "all", scripts: [{ type: "sig", keyHash: KEY }, { type: "before", slot: "100000" }] });
    expect(JSON.parse(JSON.stringify(d))).toEqual(d); // plain JSON
  });

  it("refuses a deployment the bundled blueprint no longer reproduces", () => {
    const drifted = { ...d, resolver: { ...d.resolver!, hash: "00".repeat(28) } };
    expect(() => resolutionScripts(drifted)).toThrow(/deploy the court again/);
  });

  it("publishes the court's scripts in batches under the size cap, then refers to them", () => {
    const batches = publishResolutionScriptsParts(d);
    expect(batches.length).toBeGreaterThan(1);
    const labels = batches.flat().map((p) => (p as OutputPart).label);
    expect(labels.sort()).toEqual(["reference:court.invalid", "reference:court.noWins", "reference:court.yesWins", "reference:dao.proposal", "reference:dao.stake", "reference:dao.vote", "reference:resolver"]);
    const published = withResolutionReferences(d, {
      txHash: TX("99"),
      outputs: labels.map((label, i) => ({ label, txHash: TX("99"), outputIndex: i })),
    });
    expect(publishResolutionScriptsParts(published)).toEqual([]);
    // Attached scripts of the library's parts become reference scripts.
    const s = resolutionScripts(published);
    const swapped = preferReferenceScripts(published, closePollParts({ deployment: published, poll: tallied([0n, 900n, 0n]), validFrom: T0 }));
    const sources = swapped.map((p) => (p as { witness?: { script?: { type?: string } } }).witness?.script?.type).filter(Boolean);
    expect(sources.every((t) => t === "reference")).toBe(true);
    expect(s.proposal.hash).toBe(published.dao!.proposal.hash);
  });
});

function tallied(votes: bigint[], start = T0): { name: string; utxo: UTxO; datum: ProposalDatum } {
  const d = deploy();
  const datum: ProposalDatum = {
    thresholds: CONFIG.thresholds,
    timingConfig: CONFIG.timings,
    startTime: start,
    status: { kind: "Tally", votes },
    results: [d.court!.yesWins.hash, d.court!.noWins.hash, d.court!.invalid.hash],
  };
  const name = "cc".repeat(32);
  return { name, datum, utxo: utxo("c0", 0, d.dao!.proposal.address, { lovelace: 2_000_000n, [d.dao!.proposal.hash + name]: 1n }, serializeData(proposalDatumToData(datum), "Mesh")) };
}

describe.runIf(bundled)("DAO codec and court polls", () => {
  const d = deploy();

  it("decodes the library's proposal, stake and vote datums", () => {
    const p = tallied([1n, 2n, 3n]).datum;
    expect(decodeProposalDatum(serializeData(proposalDatumToData(p), "Mesh"))).toEqual(p);
    const draft = { ...p, status: { kind: "Draft" as const, cosigningStake: 7n } };
    expect(decodeProposalDatum(serializeData(proposalDatumToData(draft), "Mesh"))).toEqual(draft);
    const stake = { owner: { kind: "key" as const, hash: KEY }, delegatee: null, locks: [{ proposalId: "cc".repeat(32), unlockTime: T0, stake: 5n }] };
    expect(decodeStakePositionDatum(serializeData(stakePositionDatumToData(stake), "Mesh"))).toEqual(stake);
    const vote = { stakeOwner: { kind: "key" as const, hash: KEY }, proposal: "cc".repeat(32), votedOption: 1, stake: 9n };
    expect(decodeVoteDatum(serializeData(voteDatumToData(vote), "Mesh"))).toEqual(vote);
  });

  it("elects a strict winner at or above the execute threshold, else no ruling", () => {
    expect(pollWinner(tallied([0n, 900n, 0n]).datum)).toBe("NoWins");
    expect(pollWinner(tallied([600n, 0n, 0n]).datum)).toBe("YesWins");
    expect(pollWinner(tallied([0n, 0n, 499n]).datum)).toBeNull(); // below execute
    expect(pollWinner(tallied([600n, 600n, 0n]).datum)).toBeNull(); // tie
    expect(pollWinner(tallied([0n, 0n, 0n]).datum)).toBeNull();
  });

  it("closes a poll: the winning court runs as the effect and mints the receipt into its own address", () => {
    const poll = tallied([0n, 900n, 0n]);
    const p = closePollParts({ deployment: d, poll, validFrom: T0 + 60_000 });
    const noWins = courtFor(d, "NoWins");
    expect(withdrawals(p)).toHaveLength(1);
    const receiptMint = mints(p).find((m) => m.policyId === noWins.hash)!;
    expect(receiptMint.assets).toEqual({ [poll.name]: "1" });
    const receipt = out(p, "receipt");
    expect(receipt.output.address).toBe(noWins.address);
    expect(valueOf(receipt)[noWins.hash + poll.name]).toBe(1n);
    // The proposal NFT burns, declaring the NoWins court as the winner.
    const burn = mints(p).find((m) => m.policyId === d.dao!.proposal.hash)!;
    expect(burn.assets).toEqual({ [poll.name]: "-1" });
    // No winner: the poll closes without a ruling.
    const none = closePollParts({ deployment: d, poll: tallied([0n, 0n, 0n]), validFrom: T0 + 60_000 });
    expect(withdrawals(none)).toHaveLength(0);
    expect(outputs(none)).toHaveLength(0);
  });

  it("votes with a stake position: expired locks pruned, the vote lock last", () => {
    const voting = { ...tallied([]), datum: { ...tallied([]).datum, status: { kind: "Voting" as const } } };
    const stake: StakeRef = {
      name: "dd".repeat(32),
      stake: 1000n,
      utxo: utxo("5a", 0, d.dao!.stake.address, { lovelace: 5_000_000n }),
      datum: {
        owner: { kind: "key", hash: KEY },
        delegatee: null,
        locks: [
          { proposalId: "01".repeat(32), unlockTime: T0 - 1, stake: 1000n },
          { proposalId: "02".repeat(32), unlockTime: T0 + 5_000, stake: 1000n },
        ],
      },
    };
    const p = votePollParts({ deployment: d, poll: voting, stake, ruling: "Invalid", daoSettingsUtxo: utxo("5e", 0, d.dao!.settings.address, { lovelace: 2_000_000n }), validFrom: T0 });
    const continued = outputs(p).find((o) => o.output.address === d.dao!.stake.address)!;
    expect(decodeStakePositionDatum(datumHex(continued)).locks).toEqual([
      { proposalId: "02".repeat(32), unlockTime: T0 + 5_000, stake: 1000n },
      { proposalId: voting.name, unlockTime: T0 + 40_000, stake: 1000n },
    ]);
    const vote = outputs(p).find((o) => o.output.address === d.dao!.vote.address)!;
    expect(decodeVoteDatum(datumHex(vote))).toMatchObject({ proposal: voting.name, votedOption: 2, stake: 1000n });
    expect(() => votePollParts({ deployment: d, poll: voting, stake, ruling: "Invalid", daoSettingsUtxo: stake.utxo, validFrom: T0 + 40_000 })).toThrow(/ended/);
  });
});

describe.runIf(bundled)("resolver parts", () => {
  const d = deploy();
  const m = market(d);

  it("asserts after close with the market's exact bond, stamped with the upper bound", () => {
    const seed = utxo("5d", 4, ALICE, { lovelace: 100_000_000n });
    const p = assertParts({ deployment: d, market: m, seed, outcome: "YesWins", proposer: ALICE, validFrom: T0, validUntil: T0 + 20_000 });
    const id = marketIdFromSeed({ txHash: TX("5d"), outputIndex: 4 });
    const nft = mints(p)[0]!;
    expect(nft.policyId).toBe(d.resolver!.hash);
    expect(nft.assets).toEqual({ [id]: "1" });
    expect(decodeResolverMint(redeemer(nft, { assertion: 1 }))).toEqual({ kind: "Assert", seed: { txHash: TX("5d"), outputIndex: 4 }, outputIndex: 1 });
    const a = out(p, "assertion");
    expect(a.output.address).toBe(d.resolver!.address);
    expect(valueOf(a)).toEqual({ lovelace: BOND, [d.resolver!.hash + id]: 1n });
    expect(decodeAssertionDatum(datumHex(a), 0)).toEqual({
      market: m.id,
      outcome: "YesWins",
      proposer: ALICE,
      bond: BOND,
      assertedAt: T0 + 20_000,
      livenessEnd: T0 + 40_000,
      status: { kind: "Pending" },
    });
    expect(refInputs(p)).toEqual(["market"]);
    expect(validityOf(p)).toMatchObject({ from: T0, until: T0 + 20_000 });
    // Not before close, not when no court fits, not for a key-resolved market.
    expect(() => assertParts({ deployment: d, market: m, seed, outcome: "NoWins", proposer: ALICE, validFrom: T0 - 1, validUntil: T0 + 1 })).toThrow(/close/);
    expect(() => assertParts({ deployment: d, market: m, seed, outcome: "NoWins", proposer: ALICE, validFrom: T0, validUntil: T0 + 100_001 })).toThrow(/room/);
    expect(() => assertParts({ deployment: d, market: market(d, { resolver: { kind: "key", hash: KEY } }), seed, outcome: "NoWins", proposer: ALICE, validFrom: T0, validUntil: T0 + 1 })).toThrow(/optimistic/);
  });

  describe("disputes open the court in the same transaction", () => {
    const dao = { ...CONFIG, utxo: utxo("5e", 0, d.dao!.settings.address, { lovelace: 2_000_000n }) };
    const poll = nftNameFromRef({ txHash: TX("5b"), outputIndex: 1 });
    const dispute = (over: Partial<Parameters<typeof disputeParts>[0]> = {}) =>
      disputeParts({ deployment: d, assertion: assertion(d), market: m, disputer: BOB, stake: stakeAt(d, "seat"), dao, validFrom: T0 + 21_000, validUntil: T0 + 25_000, ...over });

    it("from the court seat: matches the bond, binds the poll it opens, under the resolver's withdraw-0", () => {
      const a = assertion(d);
      const seat = stakeAt(d, "seat");
      const p = dispute();
      const next = out(p, "assertion");
      expect(valueOf(next).lovelace).toBe(2n * BOND);
      expect(decodeAssertionDatum(datumHex(next), 0)).toEqual({ ...a.datum, status: { kind: "Disputed", disputer: BOB, disputedAt: T0 + 25_000, court: poll } });
      expect(decodeAssertionSpend(redeemer(labelled(p, "assertion-in"), { assertion: 2 }))).toEqual({ kind: "Dispute", proposal: poll, outputIndex: 2 });
      // The poll: named after the seat's input, the three rulings in order, starting at the dispute.
      expect(mints(p).find((x) => x.policyId === d.dao!.proposal.hash)!.assets).toEqual({ [poll]: "1" });
      const proposal = outputs(p).find((o) => o.output.address === d.dao!.proposal.address)!;
      expect(decodeProposalDatum(datumHex(proposal))).toMatchObject({
        startTime: T0 + 25_000,
        status: { kind: "Draft", cosigningStake: 100n },
        results: [d.court!.yesWins.hash, d.court!.noWins.hash, d.court!.invalid.hash],
      });
      const seatOut = outputs(p).find((o) => o.output.address === d.dao!.stake.address)!;
      expect(decodeStakePositionDatum(datumHex(seatOut))).toEqual(lockForCreate(seat, poll, T0 + 45_000));
      // The seat acts only under the resolver's withdraw-0.
      expect(withdrawals(p).map((w) => w.label)).toEqual(["resolver"]);
      expect(refInputs(p)).toContain("market");
      expect(validityOf(p)).toMatchObject({ from: T0 + 21_000, until: T0 + 25_000 });
    });

    it("from the disputer's own position: the same transaction, without the resolver", () => {
      const p = dispute({ stake: stakeAt(d, "key") });
      expect(decodeAssertionDatum(datumHex(out(p, "assertion")), 0).status).toMatchObject({ kind: "Disputed", court: poll });
      expect(withdrawals(p)).toHaveLength(0);
    });

    it("refuses a late, repeated, understaked or courtless dispute", () => {
      expect(() => dispute({ validUntil: T0 + 30_001 })).toThrow(/liveness/);
      expect(() => dispute({ assertion: assertion(d, { status: disputed() }) })).toThrow(/pending/);
      expect(() => dispute({ stake: stakeAt(d, "seat", 99n) })).toThrow(/create threshold/);
      // The poll and a liveness must end before the resolve deadline (200 s; a poll is 60 s, liveness 20 s).
      const lateLiveness = assertion(d, { livenessEnd: T0 + 150_000 });
      expect(() => dispute({ assertion: lateLiveness, validUntil: T0 + 120_001 })).toThrow(/Too late/);
      expect(() => dispute({ assertion: lateLiveness, validUntil: T0 + 120_000 })).not.toThrow();
      expect(() => dispute({ market: market(d, { outcome: "YesWins" }) })).toThrow(/resolved/);
    });
  });

  describe("the court seat", () => {
    it("is seeded by a plain ada UTxO at the resolver's address", () => {
      const [seed] = seatSeedParts(d) as OutputPart[];
      expect(seed!.output.address).toBe(d.resolver!.address);
      expect(valueOf(seed!)).toEqual({ lovelace: 2_000_000n });
      expect(seed!.output.plutus_data ?? null).toBeNull();
    });

    it("opens from its seed with OpenSeat: owned by the resolver, named after the seed", () => {
      const seed = utxo("5c", 1, d.resolver!.address, { lovelace: 2_000_000n });
      const p = openSeatParts({ deployment: d, seed, amount: 1_000n });
      expect(decodeAssertionSpend(redeemer(labelled(p, "seat-seed")))).toEqual({ kind: "OpenSeat" });
      const name = nftNameFromRef(seed.input);
      const nft = mints(p).find((x) => x.policyId === d.dao!.stake.hash)!;
      expect(nft.assets).toEqual({ [name]: "1" });
      // CreatePosition { owner_utxo: the seed's out ref, out_idx }.
      const createPosition: unknown = { constructor: 0n, fields: [{ constructor: 0n, fields: [{ bytes: TX("5c") }, { int: 1n }] }, { int: 3n }] };
      expect(redeemer(nft, { seat: 3 })).toEqual(createPosition);
      const seat = out(p, "seat");
      expect(seat.output.address).toBe(d.dao!.stake.address);
      expect(valueOf(seat)).toEqual({ lovelace: 15_000_000n, [d.dao!.stake.hash + name]: 1n, [d.dao!.token.policy + d.dao!.token.name]: 1_000n });
      expect(decodeStakePositionDatum(datumHex(seat))).toEqual({ owner: { kind: "script", hash: d.resolver!.hash }, delegatee: null, locks: [] });
      expect(withdrawals(p)).toHaveLength(0);
      // Only a plain ada UTxO at the resolver's address seeds a seat.
      for (const bad of [
        utxo("5c", 0, ALICE, { lovelace: 5_000_000n }),
        utxo("5c", 0, d.resolver!.address, { lovelace: 5_000_000n, [KEY + "00"]: 1n }),
        utxo("5c", 0, d.resolver!.address, { lovelace: 5_000_000n }, serializeData(mConStr0([]), "Mesh")),
        assertion(d).utxo,
      ]) {
        expect(() => openSeatParts({ deployment: d, seed: bad, amount: 1n })).toThrow(/plain ada/);
      }
      const recorded = withSeat(d, seed, { outputs: [{ label: "seat", txHash: TX("f0"), outputIndex: 2 }] });
      expect(recorded.dao!.seat).toEqual({ name, createdAt: { txHash: TX("f0"), outputIndex: 2 } });
    });

    it("takes deposits that prune its expired locks once it holds 16, under the resolver's withdraw-0", () => {
      const lock = (i: number, unlockTime: number) => ({ proposalId: i.toString(16).padStart(64, "0"), unlockTime, stake: 1_000n });
      const locks = [lock(1, T0 - 1), ...Array.from({ length: SEAT_PRUNE_THRESHOLD - 1 }, (_, i) => lock(i + 2, T0 + 5_000))];
      const seat = stakeAt(d, "seat", 1_000n, locks);
      const p = seatDepositParts({ deployment: d, seat, amount: 500n, validFrom: T0 });
      const next = out(p, "seat");
      expect(valueOf(next)[d.dao!.token.policy + d.dao!.token.name]).toBe(1_500n);
      expect(decodeStakePositionDatum(datumHex(next)).locks).toEqual(locks.slice(1));
      expect(redeemer(labelled(p, "seat-in"))).toEqual({ constructor: 0n, fields: [] });
      expect(withdrawals(p).map((w) => w.label)).toEqual(["resolver"]);
      expect(validityOf(p)?.from).toBe(T0);
      // Fewer locks: nobody may churn the seat's UTxO.
      expect(() => seatDepositParts({ deployment: d, seat: stakeAt(d, "seat", 1_000n, locks.slice(1)), amount: 0n, validFrom: T0 })).toThrow(/16 locks/);
    });
  });

  it("finalizes after liveness: burn, resolve, resolver withdraw-0, bond back under the assertion's tag", () => {
    const a = assertion(d);
    const p = finalizeParts({ deployment: d, assertion: a, market: m, validFrom: T0 + 30_001, validUntil: T0 + 100_000 });
    expect(decodeAssertionSpend(redeemer(labelled(p, "assertion-in")))).toEqual({ kind: "Finalize" });
    expect(mints(p).find((x) => x.policyId === d.resolver!.hash)!.assets).toEqual({ [a.id]: "-1" });
    expect(decodeMarketDatum(datumHex(out(p, "market")), 0).outcome).toBe("YesWins");
    expect(withdrawals(p)).toHaveLength(1);
    const paid = out(p, "payout");
    expect(paid.output.address).toBe(ALICE);
    expect(valueOf(paid).lovelace).toBe(BOND);
    expect(datumHex(paid)).toBe(serializeData({ alternative: 0, fields: [TX("a1"), 0] }, "Mesh"));
    expect(validityOf(p)).toMatchObject({ from: T0 + 30_001, until: T0 + 100_000 });
    expect(() => finalizeParts({ deployment: d, assertion: a, market: m, validFrom: T0 + 30_000, validUntil: T0 + 100_000 })).toThrow(/liveness/);
  });

  it("rules from the court's receipt: the ruling resolves the market; its side takes both bonds but half of one, the treasury that half", () => {
    const poll = "cc".repeat(32);
    const a = assertion(d, { status: disputed(poll) }, 2n * BOND);
    const noWins = courtFor(d, "NoWins");
    const receipt = utxo("e1", 0, noWins.address, { lovelace: 1_500_000n, [noWins.hash + poll]: 1n });
    const p = ruleParts({ deployment: d, assertion: a, market: m, receipt, validFrom: T0 + 90_000, validUntil: T0 + 150_000 });
    expect(decodeAssertionSpend(redeemer(labelled(p, "assertion-in")))).toEqual({ kind: "Rule" });
    expect(decodeMarketDatum(datumHex(out(p, "market")), 0).outcome).toBe("NoWins");
    expect(refInputs(p)).toEqual(["receipt"]);
    expect(out(p, "payout").output.address).toBe(BOB);
    expect(valueOf(out(p, "payout")).lovelace).toBe(2n * BOND - BOND / 2n);
    expect(datumHex(out(p, "payout"))).toBe(serializeData({ alternative: 0, fields: [TX("a1"), 0] }, "Mesh"));
    const forfeit = out(p, "forfeit");
    expect(forfeit.output.address).toBe(TREASURY);
    expect(valueOf(forfeit).lovelace).toBe(BOND / 2n);
    expect(decodeTreasuryTag(datumHex(forfeit))).toEqual({ kind: "ForfeitOf", assertion: a.id });
    const yes = courtFor(d, "YesWins");
    const proposerWins = ruleParts({ deployment: d, assertion: a, market: m, receipt: utxo("e2", 0, yes.address, { lovelace: 1_500_000n, [yes.hash + poll]: 1n }), validFrom: T0, validUntil: T0 + 1 });
    expect(out(proposerWins, "payout").output.address).toBe(ALICE);
    expect(out(proposerWins, "forfeit").output.address).toBe(TREASURY);
    // Half of a bond below the minimum UTxO is topped up by the payer, never taken from the winner.
    const small = assertion(d, { status: disputed(poll), bond: 1_000_000n }, 2_000_000n);
    const tiny = ruleParts({ deployment: d, assertion: small, market: market(d, { bond: 1_000_000n }), receipt, validFrom: T0, validUntil: T0 + 1 });
    expect(valueOf(out(tiny, "payout")).lovelace).toBe(1_500_000n);
    expect(valueOf(out(tiny, "forfeit")).lovelace).toBeGreaterThan(500_000n);
    const other = utxo("e3", 0, noWins.address, { lovelace: 1_500_000n, [noWins.hash + "dd".repeat(32)]: 1n });
    expect(() => ruleParts({ deployment: d, assertion: a, market: m, receipt: other, validFrom: T0, validUntil: T0 + 1 })).toThrow(/receipt/);
  });

  describe("withdraws an assertion under every branch", () => {
    const resolved = (o: MarketDatum["outcome"]) => market(d, { outcome: o });
    const late = T0 + 200_001;
    const payees = (p: PartEntry[]) => outputs(p).map((o) => [o.output.address, valueOf(o).lovelace]);

    it("market settled: a matching claim takes its bond home, a contradicted one forfeits it to the treasury", () => {
      const a = assertion(d);
      expect(payees(withdrawAssertionParts({ deployment: d, assertion: a, market: resolved("YesWins"), now: T0 }))).toEqual([[ALICE, BOND]]);
      const forfeit = withdrawAssertionParts({ deployment: d, assertion: a, market: resolved("NoWins"), now: T0 });
      expect(payees(forfeit)).toEqual([[TREASURY, BOND]]);
      expect(decodeTreasuryTag(datumHex(out(forfeit, "forfeit")))).toEqual({ kind: "ForfeitOf", assertion: a.id });
      const p = withdrawAssertionParts({ deployment: d, assertion: a, market: resolved("YesWins"), now: T0 });
      expect(refInputs(p)).toEqual(["market"]);
      expect(mints(p)[0]!.assets).toEqual({ [a.id]: "-1" });
      expect(validityOf(p)).toBeUndefined();
    });

    it("market settled: a disputed claim pays the side the outcome agrees with, half a bond to the treasury", () => {
      const a = assertion(d, { status: disputed("cc".repeat(32)) }, 2n * BOND);
      const half = BOND / 2n;
      const noWins = withdrawAssertionParts({ deployment: d, assertion: a, market: resolved("NoWins"), now: T0 });
      expect(payees(noWins)).toEqual([[BOB, 2n * BOND - half], [TREASURY, half]]);
      expect(decodeTreasuryTag(datumHex(out(noWins, "forfeit")))).toEqual({ kind: "ForfeitOf", assertion: a.id });
      expect(payees(withdrawAssertionParts({ deployment: d, assertion: a, market: resolved("YesWins"), now: T0 }))).toEqual([[ALICE, 2n * BOND - half], [TREASURY, half]]);
    });

    it("market never settled: after the deadline, by status and court", () => {
      expect(() => withdrawAssertionParts({ deployment: d, assertion: assertion(d), market: m, now: T0 + 200_000 })).toThrow(/deadline/);
      const pending = withdrawAssertionParts({ deployment: d, assertion: assertion(d), market: m, now: late });
      expect(payees(pending)).toEqual([[ALICE, BOND]]);
      expect(validityOf(pending)?.from).toBe(late);
      // A court that ruled late still decides.
      const poll = "cc".repeat(32);
      const bound = assertion(d, { status: disputed(poll) }, 2n * BOND);
      const noWins = courtFor(d, "NoWins");
      const receipt = utxo("e1", 0, noWins.address, { lovelace: 1_500_000n, [noWins.hash + poll]: 1n });
      const ruled = withdrawAssertionParts({ deployment: d, assertion: bound, market: m, receipt, now: late });
      expect(payees(ruled)).toEqual([[BOB, 2n * BOND - BOND / 2n], [TREASURY, BOND / 2n]]);
      expect(refInputs(ruled)).toEqual(["market", "receipt"]);
      // No receipt: each side takes its own bond back, but only after the claim
      // deadline (until then a ruling that exists can still be shown).
      expect(() => withdrawAssertionParts({ deployment: d, assertion: bound, market: m, receipt: null, now: T0 + 300_000 })).toThrow(/claim deadline/);
      const split = withdrawAssertionParts({ deployment: d, assertion: bound, market: m, receipt: null, now: T0 + 300_001 });
      expect(payees(split)).toEqual([
        [BOB, BOND],
        [ALICE, BOND],
      ]);
      expect(validityOf(split)?.from).toBe(T0 + 300_001);
      const self = assertion(d, { status: { kind: "Disputed", disputer: ALICE, disputedAt: T0 + 20_000, court: poll } }, 2n * BOND);
      expect(payees(withdrawAssertionParts({ deployment: d, assertion: self, market: m, now: T0 + 300_001 }))).toEqual([[ALICE, 2n * BOND]]);
    });
  });
});
