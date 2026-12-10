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
  Moiety,
} from "./client.js";
import { LOVELACE, type OutRef, outRefToData, type ProtocolParams } from "./codec.js";
import { courtFor, courtTokenUnit, type DaoConfig, pollLength, pollPhases, type StakeRef } from "./dao.js";
import type { Deployment } from "./deployment.js";
import { type Actor, canRun, Devnet, mustFail, replacing } from "./devnet.helpers.js";
import { questionHash } from "./market.js";
import { waitUntil } from "./node.js";
import { finalizeParts, ruleParts } from "./resolver.js";

// Optimistic resolution on a real local devnet (Yaci DevKit), with a
// contracts-library DAO as the court. Market A: an undisputed assertion
// finalizes after its liveness. Market B: two assertions are disputed; each
// dispute is bound to its own DAO poll opened in the same transaction; the
// juror votes, both polls are tallied and closed (each winning ruling mints
// its receipt); the first ruling resolves market B and pays the disputer both
// bonds, the second assertion is withdrawn the same way. Four transactions that
// break a resolver rule must be refused by the node.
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
/** Validity window of assert, dispute and bind-court: their upper bound is stamped on chain. */
const STAMP_MS = 20_000;
const LIVENESS = 20_000;
const CONFIG: DaoConfig = {
  // The juror's creating position (100) clears `accept` on its own; its voting
  // position (1000) clears `execute`.
  thresholds: { create: 100n, cosign: 1n, accept: 100n, vote: 1n, execute: 500n },
  timings: { draftLength: 20_000, votingLength: 20_000, tallyLength: 20_000 },
};
/** Room for a full poll and a liveness after any bind, plus slack. */
const COURT_WINDOW = pollLength(CONFIG.timings) + LIVENESS + 10_000;

(canRun ? describe : describe.skip)("Optimistic resolution on a Yaci devnet", () => {
  const devnet = new Devnet();
  const { provider } = devnet;
  let deployment: Deployment;
  let admin: Actor, alice: Actor, bob: Actor, carol: Actor, dave: Actor, juror: Actor;
  let treasury: string;
  const client: Record<string, Moiety> = {};
  let marketA: string;
  let marketB: string;
  const assertions: Record<"a" | "b1" | "b2", OutRef> = {} as never;
  const polls: Record<"p1" | "p2", string> = {} as never;
  let creating: StakeRef; // the juror's position that opens polls
  const votingStake = 1000n;

  const as = (a: Actor) => client[a.name]!;
  const submit = devnet.submit.bind(devnet);
  const outRef = (built: { outputs: readonly { label?: string; txHash: string; outputIndex: number }[] }, label: string) => {
    const out = built.outputs.find((o) => o.label === label)!;
    return { txHash: out.txHash, outputIndex: out.outputIndex };
  };
  const refreshCreating = async () => {
    creating = (await as(juror).stakePositions()).find((p) => p.stake === 100n)!;
  };

  beforeAll(async () => {
    await devnet.init();
    [admin, alice, bob, carol, dave, juror] = await Promise.all(
      ["admin", "alice", "bob", "carol", "dave", "juror"].map((n) => devnet.actor(n)),
    );
    treasury = (await devnet.actor("treasury")).address;
    await devnet.fund([admin, alice, bob, carol, dave, juror], (a) => (a === admin ? "5000" : "2000"));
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
      await buildCourtTokenMint({ provider, network, wallet: admin.wallet, deployment, recipients: [{ address: juror.address, quantity: 1100n }] }),
      admin,
    );
    for (const a of [admin, alice, bob, carol, dave, juror]) {
      client[a.name] = new Moiety({ provider, network, wallet: a.wallet, deployment, stampTtlMs: STAMP_MS });
    }

    // Every court/resolver script is published, at the unspendable holder.
    for (const d of [deployment.resolver!, deployment.court!.yesWins, deployment.court!.noWins, deployment.court!.invalid, deployment.dao!.stake, deployment.dao!.proposal, deployment.dao!.vote]) {
      expect(d.reference).not.toBeNull();
      const [held] = await provider.fetchUTxOs(d.reference!.txHash, d.reference!.outputIndex);
      expect(held?.output.scriptHash).toBe(d.hash);
      expect(held?.output.address).toBe(deployment.referenceHolder.address);
    }
    expect(deployment.dao!.token.label).toMatch(/Demo court token/);
    expect((await as(juror).daoSettings()).thresholds).toEqual(CONFIG.thresholds);

    // The juror stakes: one position to open polls, one to vote.
    await submit(await as(juror).stake(100n), juror);
    await submit(await as(juror).stake(1000n), juror);
    const positions = await as(juror).stakePositions();
    expect(positions.map((p) => p.stake)).toEqual([1000n, 100n]);
    await refreshCreating();
    expect(quantityOf(positions[0]!.utxo, courtTokenUnit(deployment))).toBe(1000n);
  }, 300_000);

  it("creates two markets the resolver decides, and mints", async () => {
    const terms = async (question: string) => {
      const t = await devnet.now();
      return {
        question: questionHash(question),
        collateral: LOVELACE,
        unit: UNIT,
        closeTime: t + 40_000,
        resolveDeadline: t + 40_000 + 180_000,
        claimDeadline: t + 40_000 + 180_000 + 60_000,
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

  it("takes assertions once trading closes", async () => {
    const market = await as(alice).market(marketB);
    await waitUntil(provider, market.datum.closeTime + 1000);
    const [a, b2] = await Promise.all([as(alice).assert(marketA, "YesWins"), as(carol).assert(marketB, "YesWins")]);
    await Promise.all([submit(a.built, alice), submit(b2.built, carol)]);
    const b1 = await as(alice).assert(marketB, "YesWins");
    await submit(b1.built, alice);
    assertions.a = outRef(a.built, "assertion");
    assertions.b1 = outRef(b1.built, "assertion");
    assertions.b2 = outRef(b2.built, "assertion");
    const listed = await as(bob).assertions(marketB);
    expect(listed.map((x) => refString(x.ref)).sort()).toEqual([refString(assertions.b1), refString(assertions.b2)].sort());
    const datum = (await as(bob).assertion(assertions.a)).datum;
    expect(datum).toMatchObject({ market: marketA, outcome: "YesWins", proposer: alice.address, bond: BOND, status: { kind: "Pending" } });
    expect(datum.livenessEnd - datum.assertedAt).toBe(LIVENESS);
    expect((await as(bob).assertion(assertions.a)).held).toBeGreaterThanOrEqual(BOND);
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

  it("takes both disputes on market B within liveness, each adding the bond", async () => {
    await Promise.all([submit(await as(bob).dispute(assertions.b1), bob), submit(await as(dave).dispute(assertions.b2), dave)]);
    // The assertion moved: find it again by market.
    const listed = await as(bob).assertions(marketB);
    const b1 = listed.find((x) => x.datum.proposer === alice.address)!;
    const b2 = listed.find((x) => x.datum.proposer === carol.address)!;
    assertions.b1 = b1.ref;
    assertions.b2 = b2.ref;
    expect(b1.datum.status).toMatchObject({ kind: "Disputed", disputer: bob.address, court: null });
    expect(b2.datum.status).toMatchObject({ kind: "Disputed", disputer: dave.address, court: null });
    expect(b1.held).toBeGreaterThanOrEqual(2n * BOND);
    expect((await as(bob).courtStatus(b1.ref)).stage).toBe("unbound");
  }, STEP);

  it("binds the first dispute to a court poll opened in the same transaction", async () => {
    const { built, poll } = await as(juror).bindCourt(assertions.b1, creating);
    await submit(built, juror);
    polls.p1 = poll;
    assertions.b1 = outRef(built, "assertion");
    const a = await as(bob).assertion(assertions.b1);
    expect(a.datum.status).toMatchObject({ kind: "Disputed", court: poll });
    const status = await as(bob).courtStatus(assertions.b1);
    expect(status.stage).toBe("draft");
    const p = await as(bob).poll(poll);
    expect(p.datum.results).toEqual([deployment.court!.yesWins.hash, deployment.court!.noWins.hash, deployment.court!.invalid.hash]);
    await refreshCreating();
  }, STEP);

  it("refuses binding a dispute to a poll that already exists (node)", async () => {
    const a = await as(dave).assertion(assertions.b2);
    const market = await as(dave).market(marketB);
    const resolver = deployment.resolver!;
    const next = { ...a.datum, status: { ...a.datum.status, court: polls.p1 } } as typeof a.datum;
    const parts: PartEntry[] = [
      spend.plutus({
        label: "assertion-in",
        utxo: a.utxo,
        script: { reference: resolver.reference!, scriptHash: resolver.hash, version: "V3" },
        redeemer: { data: (tx) => assertionSpendToData({ kind: "BindCourt", proposal: polls.p1, outputIndex: tx.output("assertion") }) },
      }),
      output({
        label: "assertion",
        address: a.utxo.output.address,
        value: { lovelace: a.held, [resolver.hash + a.id]: 1n },
        datum: { type: "inline", data: assertionDatumToData(next) },
      }),
      referenceInput({ utxo: market.utxo }),
      referenceInput({ utxo: (await as(dave).poll(polls.p1)).utxo }),
    ];
    await devnet.expectNodeRejects(parts, dave, /assertion-in/);
  }, STEP);

  it("binds the second dispute to its own poll and opens both for voting", async () => {
    const { built, poll } = await as(juror).bindCourt(assertions.b2, creating);
    await submit(built, juror);
    polls.p2 = poll;
    assertions.b2 = outRef(built, "assertion");
    expect(polls.p2).not.toBe(polls.p1);
    for (const p of [polls.p1, polls.p2]) await submit(await as(juror).acceptPoll(p), juror);
    expect((await as(bob).courtStatus(assertions.b1)).stage).toBe("voting");
  }, STEP);

  it("lets the juror vote: NoWins on the first poll, YesWins on the second", async () => {
    await submit(await as(juror).vote(polls.p1, "NoWins"), juror);
    await submit(await as(juror).vote(polls.p2, "YesWins"), juror);
    const voter = (await as(juror).stakePositions()).find((p) => p.stake === votingStake)!;
    expect(voter.datum.locks.map((l) => l.proposalId).sort()).toEqual([polls.p1, polls.p2].sort());
  }, STEP);

  it("refuses a dispute after the liveness ended (node)", async () => {
    const a = await as(bob).assertion(assertions.a);
    const market = await as(bob).market(marketA);
    await waitUntil(provider, a.datum.livenessEnd + 1000);
    const t = await devnet.now();
    const stamp = as(bob).slotStart(t + STAMP_MS);
    const resolver = deployment.resolver!;
    const next = { ...a.datum, status: { kind: "Disputed" as const, disputer: bob.address, disputedAt: stamp, court: null } };
    const parts: PartEntry[] = [
      spend.plutus({
        label: "assertion-in",
        utxo: a.utxo,
        script: { reference: resolver.reference!, scriptHash: resolver.hash, version: "V3" },
        redeemer: { data: (tx) => assertionSpendToData({ kind: "Dispute", outputIndex: tx.output("assertion") }) },
      }),
      output({
        label: "assertion",
        address: a.utxo.output.address,
        value: { lovelace: a.held + BOND, [resolver.hash + a.id]: 1n },
        datum: { type: "inline", data: assertionDatumToData(next) },
      }),
      referenceInput({ utxo: market.utxo }),
      validity({ from: t, until: stamp }),
    ];
    await devnet.expectNodeRejects(parts, bob, /assertion-in/);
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

  it("rules on the first dispute: market B resolves NoWins and the disputer takes both bonds", async () => {
    const a = await as(bob).assertion(assertions.b1);
    const { built, ruling } = await as(bob).rule(assertions.b1);
    expect(ruling).toBe("NoWins");
    await submit(built, bob);
    expect((await as(bob).market(marketB)).datum.outcome).toBe("NoWins");
    const paid = built.outputs.find((o) => o.label === "payout")!;
    expect(paid.address).toBe(bob.address);
    expect(paid.value.lovelace).toBe(a.held);
    expect(a.held).toBeGreaterThanOrEqual(2n * BOND);
  }, STEP);

  it("withdraws the second assertion once the market is settled: its disputer takes both bonds", async () => {
    const a = await as(dave).assertion(assertions.b2);
    expect(decodeAssertionDatum(a.utxo.output.plutusData!, 0).status).toMatchObject({ court: polls.p2 });
    const built = await as(dave).withdrawAssertion(assertions.b2);
    await submit(built, dave);
    const paid = built.outputs.find((o) => o.label === "payout")!;
    expect(paid.address).toBe(dave.address);
    expect(paid.value.lovelace).toBe(a.held);
    expect(await as(dave).assertions(marketB)).toEqual([]);
  }, STEP);

  it("redeems the winning NO shares of market B", async () => {
    const { built, payout, net } = await as(bob).redeem(marketB);
    expect(payout).toBe(3n * UNIT);
    expect(net).toBe(3n * UNIT - (3n * UNIT * 200n) / 10_000n);
    await submit(built, bob);
    expect((await as(bob).positions()).find((p) => p.market === marketB)).toBeUndefined();
  }, STEP);
});
