import { nftNameFromRef } from "@contracts-library/meshjs";
import { output, type PartEntry, referenceInput, serializeData, spend, validity } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { assertionDatumToData, assertionSpendToData, decodeAssertionDatum } from "./assertion.js";
import { quantityOf, refString } from "./chain.js";
import {
  buildCourtLaunch,
  buildCourtTokenMint,
  buildLaunchSettings,
  buildPublishReferenceScripts,
  buildResolutionPublish,
  buildResolutionRegistration,
  buildSeatOpening,
  buildSeatSeed,
  Moiety,
} from "./client.js";
import { LOVELACE, type OutRef, outRefToData, type ProtocolParams, treasuryTagToData } from "./codec.js";
import {
  composeSeatDepositParts,
  courtFor,
  courtTokenUnit,
  type DaoConfig,
  pollLength,
  pollPhases,
  seatSeeds,
  type StakeRef,
} from "./dao.js";
import type { Deployment } from "./deployment.js";
import { type Actor, canRun, Devnet, mustFail, replacing } from "./devnet.helpers.js";
import { questionHash } from "./market.js";
import { waitUntil } from "./node.js";
import { composeDisputeParts, finalizeParts, ruleParts } from "./resolver.js";

// Optimistic resolution on a real local devnet (Yaci DevKit), with a
// contracts-library DAO as the court. The deployment opens the protocol's
// court seat (a DAO stake position owned by the resolver) from a plain ada
// UTxO at the resolver's address. Market A: an undisputed assertion finalizes
// after its liveness. Market B: two assertions are disputed, each dispute
// opening its own DAO poll in the same transaction: the first from the court
// seat (the disputer holds no DAO stake), the second from the disputer's own
// position. The juror votes, both polls are tallied and closed (each winning
// ruling mints its receipt); the first ruling resolves market B, the second
// assertion is withdrawn after it: each time the disputer takes both bonds but
// half of one, which goes to the treasury. Seven transactions that break a
// resolver rule must be refused by the node.
//
// Runs only when a devnet is up (INDEXER_URL) and the blueprint is bundled.

if (mustFail) {
  describe("Optimistic resolution on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;
const BOND = 10n * ADA;
const UNIT = 2n * ADA;
const STEP = 120_000;
/** Validity window of assert and dispute: their upper bound is stamped on chain. */
const STAMP_MS = 20_000;
const LIVENESS = 20_000;
const CONFIG: DaoConfig = {
  // Any position that clears `create` (100) clears `accept` on its own; the
  // juror's voting position (1000) clears `execute`.
  thresholds: { create: 100n, cosign: 1n, accept: 100n, vote: 1n, execute: 500n },
  timings: { draftLength: 20_000, votingLength: 20_000, tallyLength: 20_000 },
};
/** Room for a full poll and a liveness after any dispute, plus slack. */
const COURT_WINDOW = pollLength(CONFIG.timings) + LIVENESS + 10_000;
const SEAT_STAKE = 500n;

(canRun ? describe : describe.skip)("Optimistic resolution on a Yaci devnet", () => {
  const devnet = new Devnet();
  const { provider } = devnet;
  let deployment: Deployment;
  let admin: Actor, alice: Actor, bob: Actor, carol: Actor, juror: Actor;
  let treasury: string;
  const client: Record<string, Moiety> = {};
  let marketA: string;
  let marketB: string;
  const assertions: Record<"a" | "b1" | "b2", OutRef> = {} as never;
  const polls: Record<"p1" | "p2", string> = {} as never;
  const votingStake = 1000n;

  const as = (a: Actor) => client[a.name]!;
  const submit = devnet.submit.bind(devnet);
  const outRef = (built: { outputs: readonly { label?: string; txHash: string; outputIndex: number }[] }, label: string) => {
    const out = built.outputs.find((o) => o.label === label)!;
    return { txHash: out.txHash, outputIndex: out.outputIndex };
  };
  const connectAll = () => {
    for (const a of [admin, alice, bob, carol, juror]) {
      client[a.name] = new Moiety({ provider, network: devnet.network, wallet: a.wallet, deployment, stampTtlMs: STAMP_MS });
    }
  };
  /** The juror's position that opens polls (its 1000 votes). */
  const creating = async (): Promise<StakeRef> => (await as(juror).stakePositions()).find((p) => p.stake === 100n)!;
  /** Validity of a dispute sent now: from now to a stamp within STAMP_MS. */
  const disputeWindow = async (c: Moiety) => {
    const t = await devnet.now();
    return { validFrom: t, validUntil: c.slotStart(t + STAMP_MS) };
  };

  beforeAll(async () => {
    await devnet.init();
    [admin, alice, bob, carol, juror] = await Promise.all(["admin", "alice", "bob", "carol", "juror"].map((n) => devnet.actor(n)));
    treasury = (await devnet.actor("treasury")).address;
    await devnet.fund([admin, alice, bob, carol, juror], (a) => (a === admin ? "5000" : "2000"));
  }, 300_000);

  it("deploys Moiety, the court DAO with its demo token, and the resolver", async () => {
    const { network } = devnet;
    const params: ProtocolParams = {
      paused: false,
      feeBps: 200,
      creationFee: 3n * ADA,
      treasury,
      bond: BOND,
      liveness: LIVENESS,
      courtWindow: COURT_WINDOW,
      minClaimWindow: 30_000,
    };
    const launch = await buildLaunchSettings({ provider, network, networkName: "devnet", wallet: admin.wallet, params, applyDelay: 5_000 });
    await submit(launch.built, admin);
    const publish = await buildPublishReferenceScripts({ provider, network, wallet: admin.wallet, deployment: launch.deployment });
    await submit(publish.built, admin);

    const court = await buildCourtLaunch({
      provider,
      network,
      wallet: admin.wallet,
      deployment: publish.deployment,
      config: CONFIG,
      applyDelay: 5_000,
      tokenMintableUntil: (await devnet.now()) + 3_600_000,
    });
    await submit(court.built, admin);
    deployment = court.deployment;
    for (let next = await buildResolutionPublish({ provider, network, wallet: admin.wallet, deployment }); next; ) {
      await submit(next.built, admin);
      deployment = next.deployment;
      next = await buildResolutionPublish({ provider, network, wallet: admin.wallet, deployment });
    }
    const registration = await buildResolutionRegistration({ provider, network, wallet: admin.wallet, deployment });
    await submit(registration.built, admin);
    deployment = registration.deployment;
    await submit(
      await buildCourtTokenMint({
        provider,
        network,
        wallet: admin.wallet,
        deployment,
        recipients: [
          { address: juror.address, quantity: 1100n },
          { address: admin.address, quantity: SEAT_STAKE + 100n },
        ],
      }),
      admin,
    );
    connectAll();

    // Every court/resolver script is published, at the unspendable holder.
    for (const d of [deployment.resolver!, deployment.court!.yesWins, deployment.court!.noWins, deployment.court!.invalid, deployment.dao!.stake, deployment.dao!.proposal, deployment.dao!.vote]) {
      expect(d.reference).not.toBeNull();
      const [held] = await provider.fetchUTxOs(d.reference!.txHash, d.reference!.outputIndex);
      expect(held?.output.scriptHash).toBe(d.hash);
      expect(held?.output.address).toBe(deployment.referenceHolder.address);
    }
    expect(deployment.dao!.token.label).toMatch(/Demo court token/);
    expect((await as(juror).daoSettings()).thresholds).toEqual(CONFIG.thresholds);
    expect(await as(alice).seat()).toBeNull();

    // The juror stakes: one position to open a poll, one to vote.
    await submit(await as(juror).stake(100n), juror);
    await submit(await as(juror).stake(1000n), juror);
    const positions = await as(juror).stakePositions();
    expect(positions.map((p) => p.stake)).toEqual([1000n, 100n]);
    expect(quantityOf(positions[0]!.utxo, courtTokenUnit(deployment))).toBe(1000n);
  }, 300_000);

  it("opens the court seat from a plain ada UTxO at the resolver's address, which nothing else can spend", async () => {
    const { network } = devnet;
    await submit(await buildSeatSeed({ provider, network, wallet: admin.wallet, deployment }), admin);
    const [seed] = await seatSeeds(provider, deployment);
    expect(seed).toBeDefined();
    // The seed only ever becomes a seat: spending it any other way is refused.
    const resolver = deployment.resolver!;
    const loose: PartEntry[] = [
      spend.plutus({
        label: "seat-seed",
        utxo: seed!,
        script: { reference: resolver.reference!, scriptHash: resolver.hash, version: "V3" },
        redeemer: { data: assertionSpendToData({ kind: "OpenSeat" }) },
        datum: "none",
      }),
    ];
    await devnet.expectNodeRejects(loose, admin, /^seat-seed$/);

    const { built, deployment: withSeat } = await buildSeatOpening({ provider, network, wallet: admin.wallet, deployment, seed: seed!, amount: SEAT_STAKE });
    await submit(built, admin);
    deployment = withSeat;
    connectAll();
    const seat = (await as(bob).seat())!;
    expect(seat.name).toBe(nftNameFromRef(seed!.input));
    expect(deployment.dao!.seat).toEqual({ name: seat.name, createdAt: outRef(built, "seat") });
    expect(seat.datum).toEqual({ owner: { kind: "script", hash: deployment.resolver!.hash }, delegatee: null, locks: [] });
    expect(seat.stake).toBe(SEAT_STAKE);
    expect(await seatSeeds(provider, deployment)).toEqual([]);
  }, STEP);

  it("creates two markets the resolver decides, and mints", async () => {
    const terms = async (question: string) => {
      const t = await devnet.now();
      return {
        question: questionHash(question),
        collateral: LOVELACE,
        unit: UNIT,
        closeTime: t + 40_000,
        resolveDeadline: t + 40_000 + 240_000,
        claimDeadline: t + 40_000 + 240_000 + 60_000,
        resolver: { kind: "script" as const, hash: deployment.resolver!.hash },
      };
    };
    const a = await as(admin).createMarket(await terms("Is the resolver honest?"));
    await submit(a.built, admin);
    marketA = a.marketId;
    const b = await as(admin).createMarket(await terms("Will the court overturn a false claim?"));
    await submit(b.built, admin);
    marketB = b.marketId;
    await Promise.all([submit(await as(alice).mintSets(marketA, 5n), alice), submit(await as(bob).mintSets(marketB, 3n), bob)]);
    expect((await as(alice).market(marketA)).datum.resolver).toEqual({ kind: "script", hash: deployment.resolver!.hash });
  }, STEP);

  it("takes an assertion once trading closes", async () => {
    const market = await as(alice).market(marketA);
    await waitUntil(provider, market.datum.closeTime + 1000);
    const a = await as(alice).assert(marketA, "YesWins");
    await submit(a.built, alice);
    assertions.a = outRef(a.built, "assertion");
    const datum = (await as(bob).assertion(assertions.a)).datum;
    expect(datum).toMatchObject({ market: marketA, outcome: "YesWins", proposer: alice.address, bond: BOND, status: { kind: "Pending" } });
    expect(datum.livenessEnd - datum.assertedAt).toBe(LIVENESS);
    expect((await as(bob).assertion(assertions.a)).held).toBeGreaterThanOrEqual(BOND);
    expect((await as(bob).assertions(marketA)).map((x) => refString(x.ref))).toEqual([refString(assertions.a)]);
  }, STEP);

  it("refuses to finalize an assertion before its liveness ends (node)", async () => {
    const a = await as(bob).assertion(assertions.a);
    const market = await as(bob).market(marketA);
    const t = await devnet.now();
    expect(t).toBeLessThanOrEqual(a.datum.livenessEnd);
    const parts = finalizeParts({ deployment, assertion: a, market, validFrom: a.datum.livenessEnd + 1, validUntil: t + 120_000 });
    const early = replacing(parts, (p) => p.kind === "validity", [validity({ from: t, until: t + 60_000 })]);
    await devnet.expectNodeRejects(early, bob, /assertion-in/);
  }, STEP);

  it("refuses a dispute after the liveness ended (node)", async () => {
    const a = await as(juror).assertion(assertions.a);
    const market = await as(juror).market(marketA);
    await waitUntil(provider, a.datum.livenessEnd + 1000);
    // A complete dispute (bond, poll from the juror's own stake) but too late.
    const parts = composeDisputeParts({
      deployment,
      assertion: a,
      market,
      disputer: juror.address,
      stake: await creating(),
      dao: await as(juror).daoSettings(),
      ...(await disputeWindow(as(juror))),
    });
    await devnet.expectNodeRejects(parts, juror, /assertion-in/);
  }, STEP);

  it("finalizes market A's undisputed assertion: YesWins, the bond back to the proposer", async () => {
    const a = await as(bob).assertion(assertions.a);
    const built = await as(bob).finalize(assertions.a);
    await submit(built, bob);
    expect((await as(alice).market(marketA)).datum.outcome).toBe("YesWins");
    const paid = built.outputs.find((o) => o.label === "payout")!;
    expect(paid.address).toBe(alice.address);
    expect(paid.value.lovelace).toBe(a.held);
    expect(paid.datum?.type === "inline" && paid.datum.data.content).toBe(serializeData(outRefToData(a.ref), "Mesh"));
    expect(await as(alice).assertions(marketA)).toEqual([]);

    const { built: redeem, net } = await as(alice).redeem(marketA);
    expect(net).toBe(5n * UNIT - (5n * UNIT * 200n) / 10_000n);
    await submit(redeem, alice);
  }, STEP);

  it("takes an assertion on market B", async () => {
    const b1 = await as(alice).assert(marketB, "YesWins");
    await submit(b1.built, alice);
    assertions.b1 = outRef(b1.built, "assertion");
  }, STEP);

  it("refuses the seat opening a poll that no dispute binds (node)", async () => {
    // The seat's stake opening a poll of its own (any poll: here one with the
    // court's options) under the resolver's withdraw-0, with no dispute in the
    // transaction to bind it. A transaction mints one poll at most, and a
    // dispute must bind the poll it mints, so this is the one way the seat
    // could sponsor a poll that is not a dispute's. Only the withdraw-0 objects.
    const a = await as(bob).assertion(assertions.b1);
    const parts = composeDisputeParts({
      deployment,
      assertion: a,
      market: await as(bob).market(marketB),
      disputer: bob.address,
      stake: (await as(bob).seat())!,
      dao: await as(bob).daoSettings(),
      ...(await disputeWindow(as(bob))),
    });
    const unbound = replacing(parts, (p) => p.label === "assertion-in" || p.label === "assertion" || p.label === "market", []);
    await devnet.expectNodeRejects(unbound, bob, /^resolver$/);
  }, STEP);

  it("disputes it through the court seat: the bond matched and the court opened in one transaction", async () => {
    const { built, poll } = await as(bob).dispute(assertions.b1);
    const seat = (await as(bob).seat())!;
    expect(poll).toBe(nftNameFromRef(seat.utxo.input));
    await submit(built, bob);
    polls.p1 = poll;
    assertions.b1 = outRef(built, "assertion");
    const a = await as(bob).assertion(assertions.b1);
    const status = a.datum.status;
    expect(status).toMatchObject({ kind: "Disputed", disputer: bob.address, court: poll });
    expect(a.held).toBeGreaterThanOrEqual(2n * BOND);
    expect((await as(bob).courtStatus(assertions.b1)).stage).toBe("draft");
    const p = await as(bob).poll(poll);
    expect(p.datum.results).toEqual([deployment.court!.yesWins.hash, deployment.court!.noWins.hash, deployment.court!.invalid.hash]);
    // The poll starts exactly when the dispute is stamped.
    expect(status.kind === "Disputed" && p.datum.startTime === status.disputedAt).toBe(true);
    expect(p.datum.status).toEqual({ kind: "Draft", cosigningStake: SEAT_STAKE });
    // The seat moved on with the poll's lock; it never left the resolver.
    const moved = (await as(bob).seat())!;
    expect(moved.datum.locks.map((l) => l.proposalId)).toEqual([poll]);
    expect(moved.stake).toBe(SEAT_STAKE);
  }, STEP);

  it("takes a second assertion on market B", async () => {
    const b2 = await as(carol).assert(marketB, "YesWins");
    await submit(b2.built, carol);
    assertions.b2 = outRef(b2.built, "assertion");
    const listed = await as(bob).assertions(marketB);
    expect(listed.map((x) => refString(x.ref)).sort()).toEqual([refString(assertions.b1), refString(assertions.b2)].sort());
  }, STEP);

  it("refuses a dispute whose poll was opened earlier (node)", async () => {
    const a = await as(juror).assertion(assertions.b2);
    const market = await as(juror).market(marketB);
    const resolver = deployment.resolver!;
    const { validFrom, validUntil } = await disputeWindow(as(juror));
    const next = { ...a.datum, status: { kind: "Disputed" as const, disputer: juror.address, disputedAt: validUntil, court: polls.p1 } };
    const parts: PartEntry[] = [
      spend.plutus({
        label: "assertion-in",
        utxo: a.utxo,
        script: { reference: resolver.reference!, scriptHash: resolver.hash, version: "V3" },
        redeemer: { data: (tx) => assertionSpendToData({ kind: "Dispute", proposal: polls.p1, outputIndex: tx.output("assertion") }) },
      }),
      output({
        label: "assertion",
        address: a.utxo.output.address,
        value: { lovelace: a.held + BOND, [resolver.hash + a.id]: 1n },
        datum: { type: "inline", data: assertionDatumToData(next) },
      }),
      referenceInput({ utxo: market.utxo }),
      referenceInput({ utxo: (await as(juror).poll(polls.p1)).utxo }),
      validity({ from: validFrom, until: validUntil }),
    ];
    await devnet.expectNodeRejects(parts, juror, /assertion-in/);
  }, STEP);

  it("disputes the second assertion from the disputer's own stake position, and opens both polls for voting", async () => {
    const own = await creating();
    const { built, poll } = await as(juror).dispute(assertions.b2, { own: true });
    expect(poll).toBe(nftNameFromRef(own.utxo.input));
    await submit(built, juror);
    polls.p2 = poll;
    assertions.b2 = outRef(built, "assertion");
    expect(polls.p2).not.toBe(polls.p1);
    expect((await as(bob).assertion(assertions.b2)).datum.status).toMatchObject({ kind: "Disputed", disputer: juror.address, court: poll });
    for (const p of [polls.p1, polls.p2]) await submit(await as(juror).acceptPoll(p), juror);
    expect((await as(bob).courtStatus(assertions.b1)).stage).toBe("voting");
  }, STEP);

  it("lets the juror vote: NoWins on the first poll, YesWins on the second", async () => {
    await submit(await as(juror).vote(polls.p1, "NoWins"), juror);
    await submit(await as(juror).vote(polls.p2, "YesWins"), juror);
    const voter = (await as(juror).stakePositions()).find((p) => p.stake === votingStake)!;
    expect(voter.datum.locks.map((l) => l.proposalId).sort()).toEqual([polls.p1, polls.p2].sort());
  }, STEP);

  it("ends voting, tallies and closes both polls; each winning ruling mints its receipt", async () => {
    const later = await as(juror).poll(polls.p2);
    const { votingEnd, tallyEnd } = pollPhases(later.datum);
    await waitUntil(provider, votingEnd + 1000);
    for (const p of [polls.p1, polls.p2]) await submit(await as(juror).endVoting(p), juror);
    for (const p of [polls.p1, polls.p2]) await submit(await as(juror).tally(p), juror);
    expect((await as(juror).poll(polls.p1)).datum.status).toEqual({ kind: "Tally", votes: [0n, votingStake, 0n] });
    await waitUntil(provider, tallyEnd + 1000);
    const first = await as(juror).closePoll(polls.p1);
    expect(first.ruling).toBe("NoWins");
    await submit(first.built, juror);
    const second = await as(juror).closePoll(polls.p2);
    expect(second.ruling).toBe("YesWins");
    await submit(second.built, juror);

    const r1 = await as(bob).receiptFor(polls.p1);
    expect(r1?.ruling).toBe("NoWins");
    expect(r1?.utxo.output.address).toBe(courtFor(deployment, "NoWins").address);
    expect((await as(bob).receiptFor(polls.p2))?.ruling).toBe("YesWins");
    expect((await as(bob).courtStatus(assertions.b1)).stage).toBe("ruled");
  }, STEP + 60_000);

  it("refuses a ruling with the receipt of another poll (node)", async () => {
    const a = await as(bob).assertion(assertions.b1);
    const market = await as(bob).market(marketB);
    const other = (await as(bob).receiptFor(polls.p2))!;
    // Pretend the assertion names the second poll so the parts build; the chain reads its real datum.
    const pretend = { ...a, datum: { ...a.datum, status: { ...a.datum.status, court: polls.p2 } } } as typeof a;
    const t = await devnet.now();
    const parts = ruleParts({ deployment, assertion: pretend, market, receipt: other.utxo, validFrom: t, validUntil: t + 60_000 });
    await devnet.expectNodeRejects(parts, bob, /assertion-in/);
  }, STEP);

  /** The disputer's payout and the treasury's half bond of a decided dispute. */
  const expectDecided = (built: { outputs: readonly { label?: string; address: string; value: Record<string, bigint>; datum?: unknown }[] }, held: bigint, winner: string, assertionId: string) => {
    const paid = built.outputs.find((o) => o.label === "payout")!;
    expect(paid.address).toBe(winner);
    expect(paid.value.lovelace).toBe(held - BOND / 2n);
    const forfeit = built.outputs.find((o) => o.label === "forfeit")!;
    expect(forfeit.address).toBe(treasury);
    expect(forfeit.value.lovelace).toBe(BOND / 2n);
    const tag = forfeit.datum as { type: string; data: { content: string } };
    expect(tag.data.content).toBe(serializeData(treasuryTagToData({ kind: "ForfeitOf", assertion: assertionId }), "Mesh"));
  };

  it("rules on the first dispute: market B resolves NoWins; the disputer takes both bonds but half of one, the treasury that half", async () => {
    const a = await as(bob).assertion(assertions.b1);
    expect(a.held).toBeGreaterThanOrEqual(2n * BOND);
    const { built, ruling } = await as(bob).rule(assertions.b1);
    expect(ruling).toBe("NoWins");
    await submit(built, bob);
    expect((await as(bob).market(marketB)).datum.outcome).toBe("NoWins");
    expectDecided(built, a.held, bob.address, a.id);
  }, STEP);

  it("withdraws the second assertion once the market is settled: the outcome decides it the same way", async () => {
    const a = await as(juror).assertion(assertions.b2);
    expect(decodeAssertionDatum(a.utxo.output.plutusData!, 0).status).toMatchObject({ court: polls.p2 });
    const built = await as(juror).withdrawAssertion(assertions.b2);
    await submit(built, juror);
    expectDecided(built, a.held, juror.address, a.id);
    expect(await as(juror).assertions(marketB)).toEqual([]);
  }, STEP);

  it("refuses a deposit into the seat before it holds 16 locks (node)", async () => {
    // Nobody may churn the seat's UTxO under the disputes built on it.
    const seat = (await as(admin).seat())!;
    expect(seat.datum.locks).toHaveLength(1);
    const parts = composeSeatDepositParts({ deployment, seat, amount: 100n, validFrom: await devnet.now() });
    await devnet.expectNodeRejects(parts, admin, /^resolver$/);
  }, STEP);

  it("redeems the winning NO shares of market B", async () => {
    const { built, payout, net } = await as(bob).redeem(marketB);
    expect(payout).toBe(3n * UNIT);
    expect(net).toBe(3n * UNIT - (3n * UNIT * 200n) / 10_000n);
    await submit(built, bob);
    expect((await as(bob).positions()).find((p) => p.market === marketB)).toBeUndefined();
  }, STEP);
});
