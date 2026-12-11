import {
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mint,
  type NativeScript,
  output,
  type PartEntry,
  type PlutusScript,
  pubKeyAddress,
  resolveNativeScriptHash,
  serializeAddressObj,
  spend,
  type TxPart,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  acceptDraftParts,
  createPositionRedeemer,
  createStakePositionParts,
  daoSettingsToData,
  endProposalParts,
  endVotingStageParts,
  launchParts,
  nftNameFromRef,
  type ProposalDatum,
  type ProposalStatus,
  proposalScript,
  type ProposalThresholds,
  type ProposalTimingConfig,
  registerWithdrawalScript,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScript,
  settingsScriptAddress,
  type StakePositionDatum,
  stakePositionDatumToData,
  stakeRedeemerToData,
  stakeScript,
  tallyParts,
  type VoteDatum,
  voteParts,
  voteScript,
} from "@contracts-library/meshjs";

import { assertionSpendToData, type CourtEffects, courtEffectsToData } from "./assertion.js";
import { applied, LANGUAGE_VERSION, requireBlueprint, scriptInfo, type ScriptInfo } from "./blueprint.js";
import { DEFAULT_COINS_PER_UTXO_SIZE, flattenParts, minLovelace, quantityOf } from "./chain.js";
import { type Credential, decodeCredential, type Outcome, outcomeToData, type PlutusJson } from "./codec.js";
import type { DeployedScript, Deployment } from "./deployment.js";
import type { SettingsDeployment } from "./settings.js";

// The court of the optimistic resolver: a contracts-library DAO (its own
// Settings instance holding DaoSettings, and the stake, proposal and vote
// validators), whose polls have three options, the three court ruling scripts
// (YesWins, NoWins, Invalid). The winning ruling runs as the poll's effect and
// mints a permanent receipt named after the poll at its own address; the
// resolver reads that receipt. This module derives and deploys all of it and
// wraps the library's DAO parts with the deployment's scripts. Browser-safe.
//
// Parameter chain: DAO settings (seed, key, delay) → stake/proposal/vote
// (court token, DAO settings NFT) → court(proposal_policy, ruling) ×3 →
// resolver(market_policy, proposal_policy, stake_policy, CourtEffects).
//
// The court seat: a DAO stake position owned by Script(resolver), holding
// enough court tokens to open polls. The resolver lets it open exactly the
// poll of the one dispute in a transaction (or take a deposit), so anyone can
// dispute without DAO stake of their own. A stake position's owner is the
// payment credential of the UTxO its creation spends: a seat is created by
// spending a plain ada UTxO at the resolver's address (`OpenSeat`, see
// `seatSeedParts` and `openSeatParts`).

/** Poll option of each ruling: the order of a court poll's `results`. */
export const RULINGS: readonly Outcome[] = ["YesWins", "NoWins", "Invalid"];

/** DAO governance parameters: thresholds in court-token units, timings in ms. */
export type DaoConfig = { thresholds: ProposalThresholds; timings: ProposalTimingConfig };

/**
 * The court's governance token. On test networks it is a demo token: a
 * native-script policy that only the deployer's key can mint, and only before
 * `mintableUntil` (after which the supply is fixed). It is not a real
 * governance token and confers nothing outside this deployment.
 */
export type CourtToken = {
  policy: string;
  name: string;
  script: NativeScript;
  /** POSIX ms (a slot start) after which nobody can mint. */
  mintableUntil: number;
  label: string;
};

/** A deployed DAO acting as the court. JSON-safe (thresholds as strings). */
export type DaoDeployment = {
  /** The DAO's Settings instance (the library's untyped `settings` validator). */
  settings: SettingsDeployment & { policyId: string; tokenName: string; address: string };
  token: CourtToken;
  thresholds: { create: string; cosign: string; accept: string; vote: string; execute: string };
  timings: ProposalTimingConfig;
  stake: DeployedScript;
  proposal: DeployedScript;
  vote: DeployedScript;
  /**
   * The court seat, once opened: its stake NFT name (how it is found; its UTxO
   * moves with every poll it opens) and the UTxO it was created at.
   */
  seat?: { name: string; createdAt: { txHash: string; outputIndex: number } };
};

/** The three court ruling scripts. */
export type CourtDeployment = { yesWins: DeployedScript; noWins: DeployedScript; invalid: DeployedScript };

const COURT_KEYS = { YesWins: "yesWins", NoWins: "noWins", Invalid: "invalid" } as const;

// ---------------------------------------------------------------- derivation

/** A demo court token policy: `all [sig admin, before lockSlot]`. */
export function demoCourtToken(p: {
  adminKeyHash: string;
  lockSlot: number;
  mintableUntil: number;
  name?: string;
}): CourtToken {
  const script: NativeScript = {
    type: "all",
    scripts: [
      { type: "sig", keyHash: p.adminKeyHash },
      { type: "before", slot: String(p.lockSlot) },
    ],
  };
  return {
    policy: resolveNativeScriptHash(script),
    name: p.name ?? "4d6f69657479436f757274", // "MoietyCourt"
    script,
    mintableUntil: p.mintableUntil,
    label:
      "Demo court token for test networks: minted only by the deployer's key, only before " +
      "mintableUntil. Not a real governance token.",
  };
}

const daoSettingsParams = (s: SettingsDeployment) => ({
  seedUtxo: s.seedUtxo,
  proposeAuth: { kind: "key" as const, hash: s.authKeyHash },
  applyAuth: { kind: "key" as const, hash: s.authKeyHash },
  applyDelay: s.applyDelay,
  settingsTokenName: SETTINGS_TOKEN_NAME,
});

/** The DAO's Settings script (untyped variant: DaoSettings has five fields). */
export const daoSettingsScript = (s: SettingsDeployment): PlutusScript => settingsScript(daoSettingsParams(s));

/** `court(proposal_policy, ruling)`. */
export function courtScript(proposalPolicy: string, ruling: Outcome, networkId: number, blueprint = requireBlueprint()) {
  return applied(blueprint, "court.withdraw", [proposalPolicy, outcomeToData(ruling)], networkId);
}

/** `resolver(market_policy, proposal_policy, stake_policy, court)`. */
export function resolverScript(
  marketPolicy: string,
  proposalPolicy: string,
  stakePolicy: string,
  court: CourtEffects,
  networkId: number,
  blueprint = requireBlueprint(),
) {
  return applied(
    blueprint,
    "resolver.mint",
    [marketPolicy, proposalPolicy, stakePolicy, courtEffectsToData(court)],
    networkId,
  );
}

/** Every script of the court and the resolver, compiled. */
export type ResolutionScripts = {
  daoSettings: ScriptInfo;
  stake: ScriptInfo;
  proposal: ScriptInfo;
  vote: ScriptInfo;
  court: Record<keyof CourtDeployment, ScriptInfo>;
  resolver: ScriptInfo;
};

function deriveResolution(
  marketPolicy: string,
  daoSettings: SettingsDeployment,
  token: Pick<CourtToken, "policy" | "name">,
  networkId: number,
): ResolutionScripts {
  const settings = daoSettingsScript(daoSettings);
  const settingsInfo = scriptInfo(settings.code, networkId);
  const params = {
    stakeTokenPolicy: token.policy,
    stakeTokenName: token.name,
    settingsPolicy: settingsInfo.hash,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const stake = scriptInfo(stakeScript(params).code, networkId);
  const proposal = scriptInfo(proposalScript(params).code, networkId);
  const vote = scriptInfo(voteScript(params).code, networkId);
  const court = {
    yesWins: courtScript(proposal.hash, "YesWins", networkId),
    noWins: courtScript(proposal.hash, "NoWins", networkId),
    invalid: courtScript(proposal.hash, "Invalid", networkId),
  };
  const effects = { yesWins: court.yesWins.hash, noWins: court.noWins.hash, invalid: court.invalid.hash };
  const resolver = resolverScript(marketPolicy, proposal.hash, stake.hash, effects, networkId);
  return { daoSettings: settingsInfo, stake, proposal, vote, court, resolver };
}

const toDeployed = (s: ScriptInfo): DeployedScript => ({ hash: s.hash, address: s.address, reference: null });

/**
 * The deployment with a court DAO and the resolver planned on it (no
 * reference scripts yet). `daoSettings` is the DAO's Settings instance-to-be.
 */
export function planResolution(
  deployment: Deployment,
  p: { daoSettings: SettingsDeployment; token: CourtToken; config: DaoConfig },
): Deployment {
  const s = deriveResolution(deployment.scripts.market.hash, p.daoSettings, p.token, deployment.networkId);
  const t = p.config.thresholds;
  return {
    ...deployment,
    dao: {
      settings: {
        ...p.daoSettings,
        policyId: s.daoSettings.hash,
        tokenName: SETTINGS_TOKEN_NAME,
        address: settingsScriptAddress(daoSettingsScript(p.daoSettings), deployment.networkId),
      },
      token: p.token,
      thresholds: {
        create: t.create.toString(),
        cosign: t.cosign.toString(),
        accept: t.accept.toString(),
        vote: t.vote.toString(),
        execute: t.execute.toString(),
      },
      timings: p.config.timings,
      stake: toDeployed(s.stake),
      proposal: toDeployed(s.proposal),
      vote: toDeployed(s.vote),
    },
    court: { yesWins: toDeployed(s.court.yesWins), noWins: toDeployed(s.court.noWins), invalid: toDeployed(s.court.invalid) },
    resolver: toDeployed(s.resolver),
  };
}

const compiled = new WeakMap<Deployment, ResolutionScripts>();

/** The deployment's court and resolver scripts; throws if it has none or they drifted. */
export function resolutionScripts(deployment: Deployment): ResolutionScripts {
  const cached = compiled.get(deployment);
  if (cached) return cached;
  const { dao, court, resolver } = deployment;
  if (!dao || !court || !resolver) throw new Error("This deployment has no court and resolver: run deploy-court");
  const s = deriveResolution(deployment.scripts.market.hash, dao.settings, dao.token, deployment.networkId);
  const pairs: [string, string, string][] = [
    ["dao.stake", s.stake.hash, dao.stake.hash],
    ["dao.proposal", s.proposal.hash, dao.proposal.hash],
    ["dao.vote", s.vote.hash, dao.vote.hash],
    ["court.yesWins", s.court.yesWins.hash, court.yesWins.hash],
    ["court.noWins", s.court.noWins.hash, court.noWins.hash],
    ["court.invalid", s.court.invalid.hash, court.invalid.hash],
    ["resolver", s.resolver.hash, resolver.hash],
  ];
  for (const [name, derived, recorded] of pairs) {
    if (derived !== recorded) {
      throw new Error(`The bundled blueprint derives ${name} = ${derived}, but the deployment records ${recorded}: deploy the court again.`);
    }
  }
  compiled.set(deployment, s);
  return s;
}

/** The court's `CourtEffects`. */
export function courtEffects(deployment: Deployment): CourtEffects {
  const c = deployment.court;
  if (!c) throw new Error("This deployment has no court");
  return { yesWins: c.yesWins.hash, noWins: c.noWins.hash, invalid: c.invalid.hash };
}

/** The DAO config as the library types it. */
export function daoConfig(dao: DaoDeployment): DaoConfig {
  const t = dao.thresholds;
  return {
    thresholds: {
      create: BigInt(t.create),
      cosign: BigInt(t.cosign),
      accept: BigInt(t.accept),
      vote: BigInt(t.vote),
      execute: BigInt(t.execute),
    },
    timings: dao.timings,
  };
}

/** draft + voting + tally: how long a poll runs. */
export const pollLength = (t: ProposalTimingConfig): number => t.draftLength + t.votingLength + t.tallyLength;

/** The Mesh unit of the court token. */
export const courtTokenUnit = (d: Deployment): string => d.dao!.token.policy + d.dao!.token.name;

// ---------------------------------------------------------------- reference scripts

/** Every court/resolver script by its key in the deployment ("dao.stake", "court.noWins", "resolver"...). */
export function resolutionEntries(deployment: Deployment): [string, DeployedScript, ScriptInfo][] {
  const s = resolutionScripts(deployment);
  const { dao, court, resolver } = deployment;
  return [
    ["resolver", resolver!, s.resolver],
    ["court.yesWins", court!.yesWins, s.court.yesWins],
    ["court.noWins", court!.noWins, s.court.noWins],
    ["court.invalid", court!.invalid, s.court.invalid],
    ["dao.stake", dao!.stake, s.stake],
    ["dao.proposal", dao!.proposal, s.proposal],
    ["dao.vote", dao!.vote, s.vote],
  ];
}

/**
 * Batches of reference-script outputs (each batch one transaction, under
 * `maxBytes` of scripts) for every court/resolver script not published yet.
 */
export function publishResolutionScriptsParts(deployment: Deployment, maxBytes = 12_000): PartEntry[][] {
  const batches: PartEntry[][] = [];
  let current: PartEntry[] = [];
  let size = 0;
  for (const [key, deployed, script] of resolutionEntries(deployment)) {
    if (deployed.reference !== null) continue;
    const bytes = script.code.length / 2;
    if (size > 0 && size + bytes > maxBytes) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(
      output({
        label: `reference:${key}`,
        address: deployment.referenceHolder.address,
        value: {},
        scriptRef: { code: script.code, version: LANGUAGE_VERSION },
      }),
    );
    size += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * The deployment with every unrecorded resolution script pointed at a
 * reference UTxO already sitting at the reference holder: a publish that
 * landed but was never written down (an interrupted deploy). Matching is by
 * script hash, so only the exact compiled script counts.
 */
export async function recoverResolutionReferences(fetcher: IFetcher, deployment: Deployment): Promise<Deployment> {
  const missing = resolutionEntries(deployment).filter(([, deployed]) => deployed.reference === null);
  if (missing.length === 0) return deployment;
  const held = await fetcher.fetchAddressUTxOs(deployment.referenceHolder.address);
  const outputs = missing.flatMap(([key, deployed]) => {
    const utxo = held.find((u) => u.output.scriptHash === deployed.hash);
    return utxo ? [{ label: `reference:${key}`, txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex }] : [];
  });
  return withResolutionReferences(deployment, { txHash: "", outputs });
}

/** The deployment pointing at the reference scripts a publish transaction made. */
export function withResolutionReferences(
  deployment: Deployment,
  built: { txHash: string; outputs: readonly { label?: string; txHash: string; outputIndex: number }[] },
): Deployment {
  const ref = (key: string, d: DeployedScript): DeployedScript => {
    const out = built.outputs.find((o) => o.label === `reference:${key}`);
    return out ? { ...d, reference: { txHash: out.txHash, outputIndex: out.outputIndex } } : d;
  };
  const { dao, court, resolver } = deployment;
  return {
    ...deployment,
    resolver: ref("resolver", resolver!),
    court: { yesWins: ref("court.yesWins", court!.yesWins), noWins: ref("court.noWins", court!.noWins), invalid: ref("court.invalid", court!.invalid) },
    dao: { ...dao!, stake: ref("dao.stake", dao!.stake), proposal: ref("dao.proposal", dao!.proposal), vote: ref("dao.vote", dao!.vote) },
  };
}

/**
 * Parts with every attached script that the deployment publishes swapped for
 * its reference script (the library's DAO parts attach their scripts).
 */
export function preferReferenceScripts(deployment: Deployment, entries: PartEntry[]): TxPart[] {
  const refs = new Map<string, { txHash: string; outputIndex: number }>();
  const all: (DeployedScript | undefined)[] = [
    deployment.scripts.market,
    deployment.scripts.shares,
    deployment.scripts.book,
    deployment.resolver,
    deployment.court?.yesWins,
    deployment.court?.noWins,
    deployment.court?.invalid,
    deployment.dao?.stake,
    deployment.dao?.proposal,
    deployment.dao?.vote,
  ];
  for (const d of all) if (d?.reference) refs.set(d.hash, d.reference);
  return flattenParts(entries).map((part) => {
    const witness = (part as { witness?: { type?: string; script?: { type?: string; scriptHash?: string } } }).witness;
    if (part.kind === "certificate" || witness?.type !== "plutus" || witness.script?.type !== "attached") return part;
    const reference = refs.get(witness.script.scriptHash ?? "");
    if (!reference) return part;
    // A reference source exactly as Mesh builds one.
    const source = (
      withdrawal.plutus({
        script: { reference, scriptHash: witness.script.scriptHash!, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr0([]) },
        amount: 0n,
      }).witness as { script: unknown }
    ).script;
    return { ...part, witness: { ...witness, script: source } } as TxPart;
  });
}

// ---------------------------------------------------------------- deployment transactions

/** Launch the DAO's Settings instance holding `DaoSettings`. */
export function launchDaoSettingsParts(p: {
  deployment: Deployment;
  seed: UTxO;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const dao = p.deployment.dao;
  if (!dao) throw new Error("Plan the court first");
  const s = resolutionScripts(p.deployment);
  const current = daoSettingsToData({
    ...daoConfig(dao),
    stakeValidator: s.stake.hash,
    proposalValidator: s.proposal.hash,
    voteValidator: s.vote.hash,
  });
  if (p.seed.input.txHash !== dao.settings.seedUtxo.txHash || p.seed.input.outputIndex !== dao.settings.seedUtxo.outputIndex) {
    throw new Error("The seed is not the one the DAO settings were planned with");
  }
  const datum = { current, next: current, nextApply: Number.MAX_SAFE_INTEGER };
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  const room = minLovelace(
    {
      address: dao.settings.address,
      value: { [dao.settings.policyId + dao.settings.tokenName]: 1n },
      datum: { type: "inline", data: settingsDatumToData(datum) },
    },
    cpus,
  );
  return launchParts({
    script: daoSettingsScript(dao.settings),
    seedUtxo: p.seed,
    datum: { current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: dao.settings.authKeyHash },
    networkId: p.deployment.networkId,
    minUtxoLovelace: room + 64n * BigInt(cpus),
  });
}

/**
 * Register the stake credentials of the resolver and the three court scripts
 * (their `publish` handlers accept registration only), so they can run as
 * withdraw-0. Pays one key deposit each.
 */
export function registerResolutionScriptsParts(deployment: Deployment): PartEntry[] {
  const s = resolutionScripts(deployment);
  return [s.resolver, s.court.yesWins, s.court.noWins, s.court.invalid].map((script) =>
    registerWithdrawalScript({ code: script.code, version: LANGUAGE_VERSION }),
  );
}

/** Mint demo court tokens (before the policy locks) and hand them out. */
export function mintCourtTokenParts(p: {
  deployment: Deployment;
  recipients: { address: string; quantity: bigint }[];
  /** At or before the token's `mintableUntil`. */
  validUntil: number;
}): PartEntry[] {
  const token = p.deployment.dao?.token;
  if (!token) throw new Error("This deployment has no court token");
  const total = p.recipients.reduce((t, r) => t + r.quantity, 0n);
  return [
    mint.native({ script: token.script, assets: { [token.name]: total } }),
    p.recipients.map((r) => output({ address: r.address, value: { [token.policy + token.name]: r.quantity } })),
    validity({ until: Math.min(p.validUntil, token.mintableUntil) }),
  ];
}

// ---------------------------------------------------------------- DAO codec (reads)

type Json = PlutusJson;
const fieldsOf = (v: Json | undefined): { index: number; fields: Json[] } => {
  if (v === undefined || !Object.hasOwn(v, "fields")) throw new Error("Expected a constructor");
  const c = v as { constructor: number | bigint; fields: Json[] };
  return { index: Number(c.constructor), fields: c.fields };
};
const int = (v: Json | undefined): bigint => {
  if (v === undefined || !("int" in v)) throw new Error("Expected an integer");
  return BigInt(v.int);
};
const bytes = (v: Json | undefined): string => {
  if (v === undefined || !("bytes" in v)) throw new Error("Expected bytes");
  return v.bytes;
};
const list = (v: Json | undefined): Json[] => {
  if (v === undefined || !("list" in v)) throw new Error("Expected a list");
  return v.list;
};
const json = (cbor: string): Json => deserializeDatum<Json>(cbor);

function decodeThresholds(v: Json): ProposalThresholds {
  const [create, cosign, accept, vote, execute] = fieldsOf(v).fields.map(int);
  return { create: create!, cosign: cosign!, accept: accept!, vote: vote!, execute: execute! };
}
function decodeTimings(v: Json): ProposalTimingConfig {
  const [d, vl, t] = fieldsOf(v).fields.map((x) => Number(int(x)));
  return { draftLength: d!, votingLength: vl!, tallyLength: t! };
}

export function decodeProposalDatum(cbor: string | Json): ProposalDatum {
  const { fields } = fieldsOf(typeof cbor === "string" ? json(cbor) : cbor);
  const status = fieldsOf(fields[3]);
  const s: ProposalStatus =
    status.index === 0
      ? { kind: "Draft", cosigningStake: int(status.fields[0]) }
      : status.index === 1
        ? { kind: "Voting" }
        : { kind: "Tally", votes: list(status.fields[0]).map(int) };
  return {
    thresholds: decodeThresholds(fields[0]!),
    timingConfig: decodeTimings(fields[1]!),
    startTime: Number(int(fields[2])),
    status: s,
    results: list(fields[4]).map(bytes),
  };
}

export function decodeStakePositionDatum(cbor: string | Json): StakePositionDatum {
  const { fields } = fieldsOf(typeof cbor === "string" ? json(cbor) : cbor);
  const delegatee = fieldsOf(fields[1]);
  return {
    owner: decodeCredential(fields[0]!),
    delegatee: delegatee.index === 0 ? decodeCredential(delegatee.fields[0]!) : null,
    locks: list(fields[2]).map((l) => {
      const [id, unlock, stake] = fieldsOf(l).fields;
      return { proposalId: bytes(id), unlockTime: Number(int(unlock)), stake: int(stake) };
    }),
  };
}

export function decodeVoteDatum(cbor: string | Json): VoteDatum {
  const { fields } = fieldsOf(typeof cbor === "string" ? json(cbor) : cbor);
  return {
    stakeOwner: decodeCredential(fields[0]!),
    proposal: bytes(fields[1]),
    votedOption: Number(int(fields[2])),
    stake: int(fields[3]),
  };
}

/** The live DAO settings (thresholds and timings a new poll snapshots). */
export function decodeDaoSettings(settingsDatumCbor: string): DaoConfig & { stake: string; proposal: string; vote: string } {
  const current = fieldsOf(json(settingsDatumCbor)).fields[0]!;
  const f = fieldsOf(current).fields;
  return {
    thresholds: decodeThresholds(f[0]!),
    timings: decodeTimings(f[1]!),
    stake: bytes(f[2]),
    proposal: bytes(f[3]),
    vote: bytes(f[4]),
  };
}

const tryOr = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- DAO reads

/** A DAO stake position. */
export type StakeRef = { utxo: UTxO; name: string; datum: StakePositionDatum; stake: bigint };

/** A court poll (DAO proposal). */
export type PollRef = { name: string; utxo: UTxO; datum: ProposalDatum };

/** A vote artifact. */
export type VoteRef = { utxo: UTxO; datum: VoteDatum };

/** The DAO's Settings UTxO and its decoded config. */
export async function fetchDaoSettings(fetcher: IFetcher, deployment: Deployment) {
  const s = deployment.dao?.settings;
  if (!s) throw new Error("This deployment has no court");
  const utxos = await fetcher.fetchAddressUTxOs(s.address, s.policyId + s.tokenName);
  const utxo = utxos.find((u) => u.output.plutusData !== undefined);
  if (!utxo) throw new Error(`DAO settings not found at ${s.address}`);
  return { utxo, ...decodeDaoSettings(utxo.output.plutusData!) };
}

/** Stake positions, optionally of one owner key. */
export async function stakePositions(fetcher: IFetcher, deployment: Deployment, ownerKeyHash?: string): Promise<StakeRef[]> {
  const dao = deployment.dao!;
  const unit = courtTokenUnit(deployment);
  const utxos = await fetcher.fetchAddressUTxOs(dao.stake.address);
  return utxos
    .map((utxo) => {
      const datum = tryOr(() => decodeStakePositionDatum(utxo.output.plutusData ?? ""));
      const nft = utxo.output.amount.find((a) => a.unit.startsWith(dao.stake.hash) && a.unit !== unit);
      if (!datum || !nft) return null;
      return { utxo, name: nft.unit.slice(dao.stake.hash.length), datum, stake: quantityOf(utxo, unit) };
    })
    .filter((s): s is StakeRef => s !== null && (ownerKeyHash === undefined || s.datum.owner.hash === ownerKeyHash));
}

/** A poll by name, or null once closed. */
export async function getPoll(fetcher: IFetcher, deployment: Deployment, name: string): Promise<PollRef | null> {
  const dao = deployment.dao!;
  const utxos = await fetcher.fetchAddressUTxOs(dao.proposal.address, dao.proposal.hash + name);
  const utxo = utxos.find((u) => u.output.plutusData !== undefined);
  if (!utxo) return null;
  const datum = tryOr(() => decodeProposalDatum(utxo.output.plutusData!));
  return datum ? { name, utxo, datum } : null;
}

/** The vote artifacts cast on a poll. */
export async function listVotes(fetcher: IFetcher, deployment: Deployment, poll: string): Promise<VoteRef[]> {
  const utxos = await fetcher.fetchAddressUTxOs(deployment.dao!.vote.address);
  return utxos
    .map((utxo) => {
      const datum = tryOr(() => decodeVoteDatum(utxo.output.plutusData ?? ""));
      return datum && datum.proposal === poll ? { utxo, datum } : null;
    })
    .filter((v): v is VoteRef => v !== null);
}

/** Phase boundaries of a poll (POSIX ms). */
export function pollPhases(datum: ProposalDatum) {
  const draftEnd = datum.startTime + datum.timingConfig.draftLength;
  const votingEnd = draftEnd + datum.timingConfig.votingLength;
  const tallyEnd = votingEnd + datum.timingConfig.tallyLength;
  return { draftEnd, votingEnd, tallyEnd };
}

/** The ruling a tallied poll elects: a strict winner at or above `execute`, else none. */
export function pollWinner(datum: ProposalDatum): Outcome | null {
  if (datum.status.kind !== "Tally") return null;
  const votes = datum.status.votes;
  const best = votes.reduce((m, v) => (v > m ? v : m), 0n);
  if (best === 0n || best < datum.thresholds.execute) return null;
  if (votes.filter((v) => v === best).length !== 1) return null;
  return RULINGS[votes.indexOf(best)] ?? null;
}

// ---------------------------------------------------------------- DAO actions

/** Enterprise address of a key credential (vote refunds go to the stake owner's key). */
export const keyAddress = (keyHash: string, networkId: number): string =>
  serializeAddressObj(pubKeyAddress(keyHash), networkId);

/**
 * Open a stake position holding `amount` court tokens, owned by `ownerKeyHash`,
 * with `extraLovelace` on top of the library's minimum so its datum can grow
 * with locks.
 */
export function stakeParts(p: {
  deployment: Deployment;
  seed: UTxO;
  ownerKeyHash: string;
  amount: bigint;
  extraLovelace?: bigint;
}): TxPart[] {
  const s = resolutionScripts(p.deployment);
  return preferReferenceScripts(
    p.deployment,
    createStakePositionParts({
      script: s.stake,
      seedUtxo: p.seed,
      owner: { keyHash: p.ownerKeyHash },
      datum: { owner: { kind: "key", hash: p.ownerKeyHash }, delegatee: null, locks: [] },
      stakedTokens: [
        { unit: courtTokenUnit(p.deployment), quantity: p.amount.toString() },
        { unit: "lovelace", quantity: (p.extraLovelace ?? 3_000_000n).toString() },
      ],
      networkId: p.deployment.networkId,
    }),
  );
}

// ---------------------------------------------------------------- the court seat

/** Locks the seat must hold before the resolver lets a deposit prune it (`seat_prune_threshold`). */
export const SEAT_PRUNE_THRESHOLD = 16;

/** The resolver's withdraw-0: how it authorizes resolutions and every use of the seat. */
export function resolverWithdrawalPart(deployment: Deployment): TxPart {
  const r = deployment.resolver;
  if (!r) throw new Error("This deployment has no resolver");
  return withdrawal.plutus({
    label: "resolver",
    script: resolverScriptInput(deployment),
    redeemer: { data: mConStr0([]) },
    amount: 0n,
  });
}

function resolverScriptInput(deployment: Deployment) {
  const r = deployment.resolver!;
  return r.reference
    ? { reference: r.reference, scriptHash: r.hash, version: LANGUAGE_VERSION }
    : { code: resolutionScripts(deployment).resolver.code, version: LANGUAGE_VERSION };
}

/**
 * The seed of a court seat: a plain ada UTxO (no datum, no tokens) at the
 * resolver's address. The resolver lets it go only into a seat named after it
 * (`openSeatParts`), which is how a stake position comes to be owned by the
 * resolver: the DAO's stake policy takes the owner from the spent UTxO.
 */
export function seatSeedParts(deployment: Deployment, lovelace = 2_000_000n): TxPart[] {
  const r = deployment.resolver;
  if (!r) throw new Error("This deployment has no resolver");
  return [output({ label: "seat-seed", address: r.address, value: { lovelace } })];
}

/** Whether a UTxO can seed a seat: at the resolver's address, ada only, no datum. */
export function isSeatSeed(deployment: Deployment, utxo: UTxO): boolean {
  return (
    utxo.output.address === deployment.resolver?.address &&
    utxo.output.amount.every((a) => a.unit === "lovelace") &&
    !utxo.output.plutusData &&
    !utxo.output.dataHash
  );
}

/** Plain ada UTxOs waiting at the resolver's address to seed a seat. */
export async function seatSeeds(fetcher: IFetcher, deployment: Deployment): Promise<UTxO[]> {
  if (!deployment.resolver) return [];
  const utxos = await fetcher.fetchAddressUTxOs(deployment.resolver.address);
  return utxos.filter((u) => isSeatSeed(deployment, u));
}

/**
 * Open a court seat: spend `seed` (see `seatSeedParts`) with `OpenSeat` and
 * mint the DAO stake position named after it, owned by Script(resolver),
 * holding `amount` court tokens (from the payer). `lovelace` leaves room for
 * the locks every poll the seat opens adds to its datum (a deposit may prune
 * them only once `SEAT_PRUNE_THRESHOLD` have piled up).
 */
export function openSeatParts(p: { deployment: Deployment; seed: UTxO; amount: bigint; lovelace?: bigint }): TxPart[] {
  const { deployment } = p;
  const dao = deployment.dao!;
  if (!isSeatSeed(deployment, p.seed)) {
    throw new Error("A seat is seeded by a plain ada UTxO (no datum, no tokens) at the resolver's address");
  }
  const s = resolutionScripts(deployment);
  const name = nftNameFromRef(p.seed.input);
  const datum: StakePositionDatum = { owner: { kind: "script", hash: deployment.resolver!.hash }, delegatee: null, locks: [] };
  return preferReferenceScripts(deployment, [
    spend.plutus({
      label: "seat-seed",
      utxo: p.seed,
      script: resolverScriptInput(deployment),
      redeemer: { data: assertionSpendToData({ kind: "OpenSeat" }) },
      datum: "none",
    }),
    mint.plutus({
      label: "seat-nft",
      script: { code: s.stake.code, version: LANGUAGE_VERSION },
      redeemer: { data: (tx) => createPositionRedeemer(p.seed.input, tx.output("seat")) },
      assets: { [name]: 1n },
    }),
    output({
      label: "seat",
      address: dao.stake.address,
      value: {
        lovelace: p.lovelace ?? 15_000_000n,
        [dao.stake.hash + name]: 1n,
        [courtTokenUnit(deployment)]: p.amount,
      },
      datum: { type: "inline", data: stakePositionDatumToData(datum) },
    }),
  ]);
}

/** The deployment recording the seat that `openSeatParts(seed)` created in `built`. */
export function withSeat(
  deployment: Deployment,
  seed: UTxO,
  built: { outputs: readonly { label?: string; txHash: string; outputIndex: number }[] },
): Deployment {
  const out = built.outputs.find((o) => o.label === "seat");
  if (!out) throw new Error("The transaction created no seat");
  const seat = { name: nftNameFromRef(seed.input), createdAt: { txHash: out.txHash, outputIndex: out.outputIndex } };
  return { ...deployment, dao: { ...deployment.dao!, seat } };
}

/** The court seat's current UTxO, or null before it is opened. */
export async function findSeat(fetcher: IFetcher, deployment: Deployment): Promise<StakeRef | null> {
  const seat = deployment.dao?.seat;
  if (!seat) return null;
  const all = await stakePositions(fetcher, deployment);
  return (
    all.find((s) => s.name === seat.name && s.datum.owner.kind === "script" && s.datum.owner.hash === deployment.resolver!.hash) ??
    null
  );
}

/**
 * A deposit into the seat (`amount` more court tokens, possibly none), which
 * prunes its expired locks; authorized by the resolver's withdraw-0 once the
 * seat holds `SEAT_PRUNE_THRESHOLD` locks.
 */
export function seatDepositParts(p: { deployment: Deployment; seat: StakeRef; amount: bigint; validFrom: number }): TxPart[] {
  if (p.seat.datum.locks.length < SEAT_PRUNE_THRESHOLD) {
    throw new Error(`The seat takes a deposit only once it holds ${SEAT_PRUNE_THRESHOLD} locks`);
  }
  return composeSeatDepositParts(p);
}

/** The seat deposit exactly as `seatDepositParts` composes it, without its client-side check. */
export function composeSeatDepositParts(p: { deployment: Deployment; seat: StakeRef; amount: bigint; validFrom: number }): TxPart[] {
  const s = resolutionScripts(p.deployment);
  const unit = courtTokenUnit(p.deployment);
  const value: Record<string, bigint> = Object.fromEntries(p.seat.utxo.output.amount.map((a) => [a.unit, BigInt(a.quantity)]));
  value[unit] = (value[unit] ?? 0n) + p.amount;
  const datum: StakePositionDatum = { ...p.seat.datum, locks: p.seat.datum.locks.filter((l) => l.unlockTime > p.validFrom) };
  return preferReferenceScripts(p.deployment, [
    spend.plutus({
      label: "seat-in",
      utxo: p.seat.utxo,
      script: { code: s.stake.code, version: LANGUAGE_VERSION },
      redeemer: { data: stakeRedeemerToData({ kind: "Deposit" }) },
    }),
    output({
      label: "seat",
      address: p.seat.utxo.output.address,
      value: value as Record<string, bigint> & { lovelace: bigint },
      datum: { type: "inline", data: stakePositionDatumToData(datum) },
    }),
    resolverWithdrawalPart(p.deployment),
    validity({ from: p.validFrom }),
  ]);
}

/** The stake datum after creating poll `poll` (its draft lock goes first). */
export function lockForCreate(stake: StakeRef, poll: string, unlockTime: number): StakePositionDatum {
  return {
    ...stake.datum,
    locks: [{ proposalId: poll, unlockTime, stake: stake.stake }, ...stake.datum.locks],
  };
}

/** The name a poll created from this stake position gets. */
export const pollNameFor = (stake: StakeRef): string => nftNameFromRef(stake.utxo.input);

/** Advance a poll from Draft to Voting (once its cosigning stake meets `accept`). */
export function acceptPollParts(p: { deployment: Deployment; poll: PollRef }): TxPart[] {
  const s = resolutionScripts(p.deployment);
  return preferReferenceScripts(
    p.deployment,
    acceptDraftParts({
      script: s.proposal,
      proposalUtxo: p.poll.utxo,
      datum: p.poll.datum,
      continuationDatum: { ...p.poll.datum, status: { kind: "Voting" } },
    }),
  );
}

/** Vote `ruling` on a poll with a stake position, valid from `validFrom` (a slot start). */
export function votePollParts(p: {
  deployment: Deployment;
  poll: PollRef;
  stake: StakeRef;
  ruling: Outcome;
  daoSettingsUtxo: UTxO;
  validFrom: number;
}): TxPart[] {
  const s = resolutionScripts(p.deployment);
  if (p.poll.datum.status.kind !== "Voting") throw new Error("The poll is not open for voting");
  const { votingEnd } = pollPhases(p.poll.datum);
  if (p.validFrom >= votingEnd) throw new Error("Voting has ended");
  if (p.stake.datum.locks.some((l) => l.proposalId === p.poll.name)) throw new Error("This position already acted on the poll");
  const locks = p.stake.datum.locks.filter((l) => l.unlockTime > p.validFrom);
  const stakeDatum: StakePositionDatum = {
    ...p.stake.datum,
    locks: [...locks, { proposalId: p.poll.name, unlockTime: votingEnd, stake: p.stake.stake }],
  };
  return preferReferenceScripts(
    p.deployment,
    voteParts({
      voteScript: s.vote,
      stakeScript: s.stake,
      stakeUtxo: p.stake.utxo,
      stakeDatum,
      proposalUtxo: p.poll.utxo,
      proposalDatum: p.poll.datum,
      settingsUtxo: p.daoSettingsUtxo,
      voteDatum: {
        stakeOwner: p.stake.datum.owner,
        proposal: p.poll.name,
        votedOption: RULINGS.indexOf(p.ruling),
        stake: p.stake.stake,
      },
      validFrom: p.validFrom,
      networkId: p.deployment.networkId,
    }),
  );
}

/** Move a poll from Voting to Tally once voting has ended. */
export function endVotingParts(p: { deployment: Deployment; poll: PollRef; validFrom: number }): TxPart[] {
  const s = resolutionScripts(p.deployment);
  return preferReferenceScripts(
    p.deployment,
    endVotingStageParts({
      script: s.proposal,
      proposalUtxo: p.poll.utxo,
      datum: p.poll.datum,
      validFrom: p.validFrom,
      continuationDatum: { ...p.poll.datum, status: { kind: "Tally", votes: p.poll.datum.results.map(() => 0n) } },
    }),
  );
}

/** Count votes into a tallying poll (each vote's lovelace back to its owner). */
export function tallyPollParts(p: {
  deployment: Deployment;
  poll: PollRef;
  votes: VoteRef[];
  daoSettingsUtxo: UTxO;
}): TxPart[] {
  const s = resolutionScripts(p.deployment);
  if (p.poll.datum.status.kind !== "Tally") throw new Error("The poll is not tallying");
  const votes = [...p.poll.datum.status.votes];
  for (const v of p.votes) votes[v.datum.votedOption] = (votes[v.datum.votedOption] ?? 0n) + v.datum.stake;
  const owner = (c: Credential) => {
    if (c.kind !== "key") throw new Error("Only key-owned votes are tallied here");
    return keyAddress(c.hash, p.deployment.networkId);
  };
  return preferReferenceScripts(
    p.deployment,
    tallyParts({
      script: s.proposal,
      proposalUtxo: p.poll.utxo,
      settingsUtxo: p.daoSettingsUtxo,
      datum: p.poll.datum,
      continuationDatum: { ...p.poll.datum, status: { kind: "Tally", votes } },
      voteScript: s.vote,
      votes: p.votes.map((v) => ({ voteUtxo: v.utxo, ownerAddress: owner(v.datum.stakeOwner) })),
    }),
  );
}

/**
 * Close a tallied poll after its tally window. With a winning ruling (strict
 * winner at or above `execute`), that ruling's court script runs as the poll's
 * effect (withdraw-0) and mints the poll's receipt into its own address,
 * where nothing can spend it; the resolver applies the ruling from it.
 */
export function closePollParts(p: {
  deployment: Deployment;
  poll: PollRef;
  validFrom: number;
  coinsPerUtxoSize?: number;
}): TxPart[] {
  const s = resolutionScripts(p.deployment);
  const ruling = pollWinner(p.poll.datum);
  const court = ruling === null ? null : s.court[COURT_KEYS[ruling]];
  const receiptUnit = court ? court.hash + p.poll.name : null;
  const parts: PartEntry[] = [
    endProposalParts({
      script: s.proposal,
      proposalUtxo: p.poll.utxo,
      datum: p.poll.datum,
      validFrom: p.validFrom,
      winnerEffect: court ? { script: { code: court.code, version: LANGUAGE_VERSION } } : undefined,
    }),
    court &&
      mint.plutus({
        label: "receipt-mint",
        script: { code: court.code, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr0([]) },
        assets: { [p.poll.name]: 1n },
      }),
    court !== null &&
      receiptUnit !== null &&
      output({
        label: "receipt",
        address: court.address,
        value: {
          [receiptUnit]: 1n,
          lovelace: minLovelace({ address: court.address, value: { [receiptUnit]: 1n } }, p.coinsPerUtxoSize),
        },
      }),
  ];
  return preferReferenceScripts(p.deployment, parts);
}

/** The court script of a ruling. */
export const courtFor = (deployment: Deployment, ruling: Outcome): DeployedScript =>
  deployment.court![COURT_KEYS[ruling]];

/** The ruling of a court script hash, or null. */
export function rulingOf(deployment: Deployment, hash: string): Outcome | null {
  for (const ruling of RULINGS) if (courtFor(deployment, ruling).hash === hash) return ruling;
  return null;
}
