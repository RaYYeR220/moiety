import {
  type IFetcher,
  mint,
  output,
  type PartEntry,
  type PlutusScriptInput,
  referenceInput,
  spend,
  type TxPart,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { createProposalParts } from "@contracts-library/meshjs";

import {
  type AssertionDatum,
  assertionDatumToData,
  assertionSpendToData,
  assertionTagToData,
  decodeAssertionDatum,
  resolverMintToData,
} from "./assertion.js";
import { LANGUAGE_VERSION } from "./blueprint.js";
import { DEFAULT_COINS_PER_UTXO_SIZE, lovelaceOf, outputAtLeast, refOf } from "./chain.js";
import { type OutRef, type Outcome, treasuryTagToData } from "./codec.js";
import {
  type DaoConfig,
  courtEffects,
  getPoll,
  lockForCreate,
  pollLength,
  pollNameFor,
  pollPhases,
  type PollRef,
  preferReferenceScripts,
  resolutionScripts,
  resolverWithdrawalPart,
  RULINGS,
  courtFor,
  type StakeRef,
} from "./dao.js";
import type { Deployment } from "./deployment.js";
import { marketIdFromSeed, type MarketRef, resolveMarketParts } from "./market.js";

// The optimistic resolver. Anyone asserts an outcome for a market that names
// the resolver, locking the market's bond; anyone may dispute it before its
// liveness ends, locking the same bond and opening the court in the same
// transaction (a DAO poll, from the protocol's court seat or the disputer's
// own stake position). An undisputed assertion finalizes after its liveness
// and its bond goes home; a disputed one is ruled on from the court's
// receipt, and the side the ruling agrees with takes both bonds but half of
// one, which goes to the market's treasury. Bond payouts are tagged with the
// assertion's out ref. Browser-safe.

/** An assertion UTxO, decoded. */
export type AssertionRef = {
  /** The assertion NFT's name (28 bytes). */
  id: string;
  utxo: UTxO;
  ref: OutRef;
  datum: AssertionDatum;
  /** Lovelace it holds (one bond, two once disputed). */
  held: bigint;
};

/** The resolver as a part takes it: its reference script, else attached. */
function resolverInput(deployment: Deployment): PlutusScriptInput {
  const r = deployment.resolver;
  if (!r) throw new Error("This deployment has no resolver: run deploy-court");
  if (r.reference) return { reference: r.reference, scriptHash: r.hash, version: LANGUAGE_VERSION };
  return { code: resolutionScripts(deployment).resolver.code, version: LANGUAGE_VERSION };
}

function requireOptimistic(deployment: Deployment, market: MarketRef): void {
  const r = deployment.resolver;
  if (!r) throw new Error("This deployment has no resolver");
  if (market.datum.resolver.kind !== "script" || market.datum.resolver.hash !== r.hash) {
    throw new Error(`Market ${market.id} is not resolved by the optimistic resolver`);
  }
}

const assertionParams = (deployment: Deployment, a: AssertionRef, datum: AssertionDatum) => ({
  label: "assertion",
  address: a.utxo.output.address,
  value: { [deployment.resolver!.hash + a.id]: 1n },
  datum: { type: "inline" as const, data: assertionDatumToData(datum) },
});

const spendAssertion = (deployment: Deployment, a: AssertionRef, redeemer: Parameters<typeof assertionSpendToData>[0] | ((outputIndex: number) => Parameters<typeof assertionSpendToData>[0])) =>
  spend.plutus({
    label: "assertion-in",
    utxo: a.utxo,
    script: resolverInput(deployment),
    redeemer: {
      data:
        typeof redeemer === "function"
          ? (tx) => assertionSpendToData(redeemer(tx.output("assertion")))
          : assertionSpendToData(redeemer),
    },
  });

const retire = (deployment: Deployment, a: AssertionRef) =>
  mint.plutus({
    label: "assertion-nft",
    script: resolverInput(deployment),
    policyId: deployment.resolver!.hash,
    redeemer: { data: resolverMintToData({ kind: "Retire" }) },
    assets: { [a.id]: -1n },
  });

const resolverWithdrawal = resolverWithdrawalPart;

/** A bond payout: lovelace to `address`, tagged with the assertion's out ref. */
const payout = (a: AssertionRef, address: string, lovelace: bigint, label = "payout") =>
  output({ label, address, value: { lovelace }, datum: { type: "inline", data: assertionTagToData(a.ref) } });

/**
 * The bonds of a dispute decided by a ruling or by the market's outcome: the
 * side the truth agrees with takes everything held but half a bond (under the
 * assertion's tag); that half goes to the market's treasury, tagged
 * `ForfeitOf` the assertion. Losing a dispute always costs half a bond.
 */
function decidedPayouts(a: AssertionRef, outcome: Outcome, treasury: string, coinsPerUtxoSize?: number): TxPart[] {
  const slashed = a.datum.bond / 2n;
  return [
    payout(a, bondWinner(a.datum, outcome), a.held - slashed),
    outputAtLeast(
      {
        label: "forfeit",
        address: treasury,
        value: {},
        datum: { type: "inline", data: treasuryTagToData({ kind: "ForfeitOf", assertion: a.id }) },
      },
      slashed,
      coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE,
    ),
  ];
}

/** Who takes the bonds when the truth is `outcome`. */
export function bondWinner(datum: AssertionDatum, outcome: Outcome): string {
  if (outcome === datum.outcome || datum.status.kind === "Pending") return datum.proposer;
  return datum.status.disputer;
}

// ---------------------------------------------------------------- parts

/**
 * Assert `outcome` for a market after its close, locking the market's bond.
 * `validUntil` must be a slot start: it becomes `asserted_at`, and liveness
 * ends `liveness` later; a full court must still fit before the deadline.
 */
export function assertParts(p: {
  deployment: Deployment;
  market: MarketRef;
  seed: UTxO;
  outcome: Outcome;
  /** Receives the bonds if the assertion stands (bech32). */
  proposer: string;
  validFrom: number;
  validUntil: number;
  coinsPerUtxoSize?: number;
}): TxPart[] {
  const { deployment, market } = p;
  requireOptimistic(deployment, market);
  const terms = market.datum;
  if (terms.outcome !== null) throw new Error("The market is resolved");
  if (p.validFrom < terms.closeTime) throw new Error("Assertions open when trading closes");
  const livenessEnd = p.validUntil + terms.liveness;
  if (livenessEnd + terms.courtWindow > terms.resolveDeadline) {
    throw new Error("Too late to assert: no room is left for a court before the resolve deadline");
  }
  const seed = refOf(p.seed);
  const id = marketIdFromSeed(seed);
  const datum: AssertionDatum = {
    market: market.id,
    outcome: p.outcome,
    proposer: p.proposer,
    bond: terms.bond,
    assertedAt: p.validUntil,
    livenessEnd,
    status: { kind: "Pending" },
  };
  return preferReferenceScripts(deployment, [
    spend.pubKey({ utxo: p.seed, label: "seed" }),
    mint.plutus({
      label: "assertion-nft",
      script: resolverInput(deployment),
      policyId: deployment.resolver!.hash,
      redeemer: { data: (tx) => resolverMintToData({ kind: "Assert", seed, outputIndex: tx.output("assertion") }) },
      assets: { [id]: 1n },
    }),
    outputAtLeast(
      {
        label: "assertion",
        address: deployment.resolver!.address,
        value: { [deployment.resolver!.hash + id]: 1n },
        datum: { type: "inline", data: assertionDatumToData(datum) },
      },
      terms.bond,
      p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE,
    ),
    referenceInput({ utxo: market.utxo, label: "market" }),
    validity({ from: p.validFrom, until: p.validUntil }),
  ]);
}

/** What a dispute transaction is made of. */
export type DisputeInput = {
  deployment: Deployment;
  assertion: AssertionRef;
  market: MarketRef;
  /** Receives the bonds if the dispute is upheld (bech32). */
  disputer: string;
  /**
   * The stake position that opens the court's poll: the protocol's court seat
   * (the resolver authorizes it), or a position the disputer owns (its key
   * signs).
   */
  stake: StakeRef;
  /** The DAO's live settings (its UTxO, thresholds and timings). */
  dao: DaoConfig & { utxo: UTxO };
  validFrom: number;
  /** A slot start, at or before the liveness end: `disputed_at` and the poll's start. */
  validUntil: number;
  coinsPerUtxoSize?: number;
};

/** Whether a stake position is the court seat (owned by the resolver). */
const isSeat = (deployment: Deployment, stake: StakeRef) =>
  stake.datum.owner.kind === "script" && stake.datum.owner.hash === deployment.resolver?.hash;

/**
 * Dispute a pending assertion before its liveness ends: match its bond and
 * open the court in the same transaction, a DAO poll whose options are the
 * three rulings, started at `validUntil` and named after `stake`'s input. The
 * poll and a liveness must end before the market's resolve deadline.
 */
export function disputeParts(p: DisputeInput): TxPart[] {
  const { assertion: a, market, stake } = p;
  if (a.datum.status.kind !== "Pending") throw new Error("Only a pending assertion can be disputed");
  if (market.datum.outcome !== null) throw new Error("The market is resolved");
  if (p.validUntil > a.datum.livenessEnd) throw new Error("The liveness window has ended");
  if (stake.stake < p.dao.thresholds.create) throw new Error("The stake position holds less than the create threshold");
  if (p.validUntil + pollLength(p.dao.timings) + market.datum.liveness > market.datum.resolveDeadline) {
    throw new Error("Too late for a court: its poll would end too close to the market's resolve deadline");
  }
  return composeDisputeParts(p);
}

/**
 * The dispute transaction exactly as `disputeParts` composes it, without its
 * client-side checks: for tools and tests that must put a transaction before
 * the validators whatever it holds.
 */
export function composeDisputeParts(p: DisputeInput): TxPart[] {
  const { deployment, assertion: a, market, stake } = p;
  const s = resolutionScripts(deployment);
  const effects = courtEffects(deployment);
  const poll = pollNameFor(stake);
  const next: AssertionDatum = {
    ...a.datum,
    status: { kind: "Disputed", disputer: p.disputer, disputedAt: p.validUntil, court: poll },
  };
  const parts: PartEntry[] = [
    createProposalParts({
      proposalScript: { code: s.proposal.code, version: LANGUAGE_VERSION },
      stakeScript: { code: s.stake.code, version: LANGUAGE_VERSION },
      stakeUtxo: stake.utxo,
      stakeDatum: lockForCreate(stake, poll, p.validUntil + p.dao.timings.draftLength),
      settingsUtxo: p.dao.utxo,
      proposalDatum: {
        thresholds: p.dao.thresholds,
        timingConfig: p.dao.timings,
        startTime: p.validUntil,
        status: { kind: "Draft", cosigningStake: stake.stake },
        results: [effects.yesWins, effects.noWins, effects.invalid],
      },
      validFrom: p.validFrom,
      validUntil: p.validUntil,
      networkId: deployment.networkId,
    }),
    // The seat acts only under the resolver's withdraw-0.
    isSeat(deployment, stake) && resolverWithdrawalPart(deployment),
    spendAssertion(deployment, a, (outputIndex) => ({ kind: "Dispute", proposal: poll, outputIndex })),
    outputAtLeast(assertionParams(deployment, a, next), a.held + a.datum.bond, p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE),
    referenceInput({ utxo: market.utxo, label: "market" }),
  ];
  return preferReferenceScripts(deployment, parts);
}

/** The market resolution and resolver authorization every conclusion carries. */
function conclude(p: {
  deployment: Deployment;
  assertion: AssertionRef;
  market: MarketRef;
  outcome: Outcome;
  validFrom: number;
  validUntil: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  requireOptimistic(p.deployment, p.market);
  if (p.assertion.datum.market !== p.market.id) throw new Error("The assertion is about another market");
  return [
    retire(p.deployment, p.assertion),
    resolveMarketParts({
      deployment: p.deployment,
      market: p.market,
      outcome: p.outcome,
      validFrom: p.validFrom,
      validUntil: p.validUntil,
      authorizer: { manual: true },
      coinsPerUtxoSize: p.coinsPerUtxoSize,
    }),
    resolverWithdrawal(p.deployment),
  ];
}

/**
 * Finalize an undisputed assertion after its liveness: it resolves the market
 * to its outcome and its bond goes back to the proposer. `validFrom` must be
 * after the liveness end.
 */
export function finalizeParts(p: {
  deployment: Deployment;
  assertion: AssertionRef;
  market: MarketRef;
  validFrom: number;
  validUntil: number;
  coinsPerUtxoSize?: number;
}): TxPart[] {
  const a = p.assertion;
  if (a.datum.status.kind !== "Pending") throw new Error("A disputed assertion is ruled on, not finalized");
  if (p.validFrom <= a.datum.livenessEnd) throw new Error("The liveness window has not ended");
  return preferReferenceScripts(p.deployment, [
    spendAssertion(p.deployment, a, { kind: "Finalize" }),
    conclude({ ...p, outcome: a.datum.outcome }),
    payout(a, a.datum.proposer, a.held),
  ]);
}

/** The ruling a court receipt records for `poll`, or null. */
export function receiptRuling(deployment: Deployment, receipt: UTxO, poll: string): Outcome | null {
  for (const ruling of RULINGS) {
    const court = courtFor(deployment, ruling);
    if (
      receipt.output.address === court.address &&
      receipt.output.amount.some((x) => x.unit === court.hash + poll && x.quantity === "1")
    ) {
      return ruling;
    }
  }
  return null;
}

/**
 * Apply the court's ruling to a disputed assertion: the receipt (read as a
 * reference input) resolves the market; the side the ruling agrees with takes
 * both bonds but half of one, which goes to the market's treasury.
 */
export function ruleParts(p: {
  deployment: Deployment;
  assertion: AssertionRef;
  market: MarketRef;
  receipt: UTxO;
  validFrom: number;
  validUntil: number;
  coinsPerUtxoSize?: number;
}): TxPart[] {
  const a = p.assertion;
  const status = a.datum.status;
  if (status.kind !== "Disputed") throw new Error("An undisputed assertion has no court");
  const ruling = receiptRuling(p.deployment, p.receipt, status.court);
  if (ruling === null) throw new Error("This is not the receipt of the assertion's poll");
  return preferReferenceScripts(p.deployment, [
    spendAssertion(p.deployment, a, { kind: "Rule" }),
    conclude({ ...p, outcome: ruling }),
    referenceInput({ utxo: p.receipt, label: "receipt" }),
    decidedPayouts(a, ruling, p.market.datum.treasury, p.coinsPerUtxoSize),
  ]);
}

/**
 * Close an assertion that will not conclude a resolution: once its market is
 * settled some other way, or after the resolve deadline with the market still
 * open. Bonds go where the resolver's rules send them: an undisputed claim
 * goes home, unless the outcome contradicts it (then it forfeits to the
 * market's treasury); a dispute the outcome (or the court's late ruling, shown
 * by its receipt) decides pays its winner both bonds but half of one, which
 * goes to the treasury; without a receipt, each side of a dispute takes its
 * own bond back, but only after the market's claim deadline.
 */
export function withdrawAssertionParts(p: {
  deployment: Deployment;
  assertion: AssertionRef;
  market: MarketRef;
  /** The court receipt of the assertion's poll, when one exists. */
  receipt?: UTxO | null;
  now: number;
  coinsPerUtxoSize?: number;
}): TxPart[] {
  const { deployment, assertion: a, market } = p;
  const { datum } = a;
  const outcome = market.datum.outcome;
  const payouts: PartEntry[] = [];
  let receiptPart: PartEntry = null;
  let window: PartEntry = null;
  if (outcome !== null) {
    if (datum.status.kind === "Pending" && outcome !== datum.outcome) {
      payouts.push(
        output({
          label: "forfeit",
          address: market.datum.treasury,
          value: { lovelace: a.held },
          datum: { type: "inline", data: treasuryTagToData({ kind: "ForfeitOf", assertion: a.id }) },
        }),
      );
    } else if (datum.status.kind === "Pending") {
      payouts.push(payout(a, datum.proposer, a.held));
    } else {
      payouts.push(decidedPayouts(a, outcome, market.datum.treasury, p.coinsPerUtxoSize));
    }
  } else {
    if (p.now <= market.datum.resolveDeadline) {
      throw new Error("The market can still be resolved: withdraw after its resolve deadline");
    }
    window = validity({ from: p.now });
    const status = datum.status;
    if (status.kind === "Pending") {
      payouts.push(payout(a, datum.proposer, a.held));
    } else {
      const ruling = p.receipt ? receiptRuling(deployment, p.receipt, status.court) : null;
      if (ruling !== null) {
        receiptPart = referenceInput({ utxo: p.receipt!, label: "receipt" });
        payouts.push(decidedPayouts(a, ruling, market.datum.treasury, p.coinsPerUtxoSize));
      } else {
        // Receipts are permanent: without one, the split waits for the claim deadline.
        if (p.now <= market.datum.claimDeadline) {
          throw new Error("Without the court's receipt, the bonds split only after the claim deadline");
        }
        if (status.disputer === datum.proposer) {
          payouts.push(payout(a, status.disputer, a.held));
        } else {
          payouts.push(payout(a, status.disputer, datum.bond, "payout-disputer"));
          payouts.push(payout(a, datum.proposer, a.held - datum.bond, "payout-proposer"));
        }
      }
    }
  }
  return preferReferenceScripts(deployment, [
    spendAssertion(deployment, a, { kind: "Withdraw" }),
    retire(deployment, a),
    referenceInput({ utxo: market.utxo, label: "market" }),
    receiptPart,
    payouts,
    window,
  ]);
}

// ---------------------------------------------------------------- reads

function toAssertionRef(deployment: Deployment, utxo: UTxO): AssertionRef | null {
  const policy = deployment.resolver!.hash;
  const nft = utxo.output.amount.find((x) => x.unit.startsWith(policy) && x.unit.length === policy.length + 56);
  if (!nft || !utxo.output.plutusData) return null;
  try {
    return {
      id: nft.unit.slice(policy.length),
      utxo,
      ref: refOf(utxo),
      datum: decodeAssertionDatum(utxo.output.plutusData, deployment.networkId),
      held: lovelaceOf(utxo),
    };
  } catch {
    return null;
  }
}

/** Live assertions, optionally of one market, oldest first. */
export async function listAssertions(fetcher: IFetcher, deployment: Deployment, market?: string): Promise<AssertionRef[]> {
  if (!deployment.resolver) return [];
  const utxos = await fetcher.fetchAddressUTxOs(deployment.resolver.address);
  return utxos
    .map((u) => toAssertionRef(deployment, u))
    .filter((a): a is AssertionRef => a !== null && (market === undefined || a.datum.market === market))
    .sort((x, y) => x.datum.assertedAt - y.datum.assertedAt);
}

/** One assertion by out ref, or null once spent. */
export async function getAssertion(fetcher: IFetcher, deployment: Deployment, ref: OutRef): Promise<AssertionRef | null> {
  const utxos = await fetcher.fetchUTxOs(ref.txHash, ref.outputIndex);
  const utxo = utxos.find((u) => u.input.outputIndex === ref.outputIndex && u.output.address === deployment.resolver?.address);
  return utxo ? toAssertionRef(deployment, utxo) : null;
}

/** The court's receipt for a poll: the ruling and the UTxO holding it, or null. */
export async function receiptFor(
  fetcher: IFetcher,
  deployment: Deployment,
  poll: string,
): Promise<{ ruling: Outcome; utxo: UTxO } | null> {
  for (const ruling of RULINGS) {
    const court = courtFor(deployment, ruling);
    const utxos = await fetcher.fetchAddressUTxOs(court.address, court.hash + poll);
    const utxo = utxos.find((u) => receiptRuling(deployment, u, poll) === ruling);
    if (utxo) return { ruling, utxo };
  }
  return null;
}

/** Where an assertion's court stands. */
export type CourtStatus =
  | { stage: "undisputed" }
  | { stage: "draft" | "voting" | "tally"; poll: PollRef; phases: ReturnType<typeof pollPhases> }
  | { stage: "ruled"; ruling: Outcome; receipt: UTxO }
  | { stage: "closed-without-ruling"; poll: string };

/** The court status of an assertion. */
export async function courtStatus(fetcher: IFetcher, deployment: Deployment, assertion: AssertionRef): Promise<CourtStatus> {
  const status = assertion.datum.status;
  if (status.kind === "Pending") return { stage: "undisputed" };
  const receipt = await receiptFor(fetcher, deployment, status.court);
  if (receipt) return { stage: "ruled", ruling: receipt.ruling, receipt: receipt.utxo };
  const poll = await getPoll(fetcher, deployment, status.court);
  if (!poll) return { stage: "closed-without-ruling", poll: status.court };
  const stage = poll.datum.status.kind === "Draft" ? "draft" : poll.datum.status.kind === "Voting" ? "voting" : "tally";
  return { stage, poll, phases: pollPhases(poll.datum) };
}

