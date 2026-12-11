import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { type BuiltTx, type MeshWallet, serializeRewardAddress } from "@meshsdk/core";

import { hasBundledBlueprint } from "./blueprint.js";
import { orderBook } from "./book.js";
import { chainTime, parseRef, refString } from "./chain.js";
import {
  buildCourtLaunch,
  buildCourtTokenMint,
  buildLaunchSettings,
  buildPublishReferenceScripts,
  buildResolutionPublish,
  buildResolutionRegistration,
  buildSeatOpening,
  buildSeatSeed,
  type Moiety,
} from "./client.js";
import {
  type AssetClass,
  type Credential,
  LOVELACE,
  type OrderKind,
  type Outcome,
  type ProtocolParams,
  type Side,
} from "./codec.js";
import {
  type DaoConfig,
  findSeat,
  listVotes,
  pollLength,
  pollPhases,
  recoverResolutionReferences,
  seatSeeds,
} from "./dao.js";
import { courtStatus, listAssertions } from "./resolver.js";
import { checkDeployment, type Deployment, SCRIPT_NAMES } from "./deployment.js";
import { canonicalJson, listMarkets, marketPhase, minimumWindows, questionHash } from "./market.js";
import {
  type ChainProvider,
  connect,
  createProvider,
  deploymentPath,
  loadDeployment,
  loadEnv,
  type MoietyEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { fetchSettings } from "./settings.js";
import { vaultTotal } from "./shares.js";

// The Moiety command line. Every command builds, signs (MNEMONIC's wallet),
// submits and waits for its transaction. The chain is the local devnet when
// INDEXER_URL is set in ../.env, else Demeter (DEMETER_API_KEY) for
// CARDANO_NETWORK. The deployment is read from (and `deploy` writes)
// deployments/<devnet|network>.json at the project root.
//
// Times are given in seconds from the chain's current time.

const USAGE = `usage: moiety <command> [arguments] [options]

  status [market]                          deployment, Settings, markets, your holdings
  deploy [--fee-bps 200] [--creation-fee 2000000] [--treasury <addr>] [--bond 10000000]
         [--liveness 7200] [--court-window 432000] [--min-claim-window 604800]
         [--apply-delay 600]               launch Settings + publish reference scripts
                                           (devnet: 60 s liveness and claim window,
                                           300 s court window, 10 s delay)
  deploy-court [--draft 86400] [--voting 172800] [--tally 86400] [--create 1000] [--cosign 1]
         [--accept 1000] [--vote 1] [--execute 1000] [--mint 1000000] [--token-window 86400]
         [--apply-delay 600] [--seat <tokens>]
                                           a DAO as the court, its demo court token, the
                                           optimistic resolver (devnet: 60 s phases) and the
                                           court seat (--seat 0: none)
  open-seat [--seat <tokens>]              open the protocol's court seat: a DAO stake position
                                           owned by the resolver that opens the poll of any
                                           dispute (default: the create/accept threshold)
  pause | unpause                          propose and apply the pause flag
  create-market --question <text> | --doc <question.json>
         [--unit 2000000] [--collateral lovelace|<policy>.<name>]
         [--close 3600 | --close-at <ISO time>] [--resolve-window <s>] [--claim-window <s>]
         [--resolver <keyhash>|optimistic] windows default to what Settings requires, at
                                           least 1 day to resolve and 30 days to claim;
                                           --doc publishes the question document (its
                                           "closes" set to the close time) in the
                                           creation tx (CIP-20, label 674)
  mint <market> <sets>                     mint complete sets
  burn <market> <sets>                     burn complete sets of an open market
  place-order <market> <yes|no> <bid|ask> <quantity> <price> [--expires <s>]
                                           the order expires at the market's close (or
                                           sooner, after --expires seconds)
  fill <txHash#index> <quantity>           fill (part of) an order
  cancel <txHash#index>                    cancel your order
  match <yesBid> <noBid> <quantity>        mint-match a YES bid with a NO bid
  match-all [--watch <s>] [--dry]          keeper: match every crossing YES/NO bid pair on
                                           every open market and keep the spread (again
                                           every <s> seconds with --watch; --dry lists them)
  resolve <market> <yes|no|invalid>        record the outcome (resolver key)
  redeem <market> [--yes N] [--no N]       redeem shares of a settled market (default: all)
  sweep <market>                           after the claim deadline, vaults to the treasury

  optimistic resolution (markets created with --resolver optimistic):
  stake <amount>                           open a DAO stake position with court tokens
  assert <market> <yes|no|invalid>         claim an outcome, locking the market's bond
  dispute <assertion txHash#index> [--own]
                                           dispute it before its liveness ends (same bond),
                                           opening its court poll from the court seat (or
                                           your own stake position) and accepting it
  seat-deposit <tokens>                    add court tokens to the seat and prune its expired
                                           locks (allowed once it holds 16)
  vote <poll> <yes|no|invalid>             vote a ruling with your stake position
  close-poll <poll>                        end voting, tally and close (waits for each phase)
  finalize <assertion>                     after liveness, an undisputed claim resolves
  rule <assertion>                         apply the court's ruling
  withdraw-assertion <assertion>           close an assertion that will not resolve the market`;

const OUTCOMES: Record<string, Outcome> = { yes: "YesWins", no: "NoWins", invalid: "Invalid" };
const SIDES: Record<string, Side> = { yes: "Yes", no: "No" };
const KINDS: Record<string, OrderKind> = { bid: "Bid", ask: "Ask" };

function pick<T>(table: Record<string, T>, value: string | undefined, what: string): T {
  const result = value === undefined ? undefined : table[value.toLowerCase()];
  if (result === undefined) throw new Error(`${what} must be one of ${Object.keys(table).join("|")}`);
  return result;
}

function int(value: string | undefined, what: string): bigint {
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`${what} must be a whole number`);
  return BigInt(value);
}

const seconds = (value: string | undefined, fallback: number, what: string): number =>
  value === undefined ? fallback * 1000 : Number(int(value, what)) * 1000;

function parseAsset(text: string): AssetClass {
  if (text === "lovelace" || text === "ada") return LOVELACE;
  const match = /^([0-9a-f]{56})\.?([0-9a-f]{0,64})$/.exec(text);
  if (!match) throw new Error("--collateral must be lovelace or <policyId>.<assetNameHex>");
  return { policy: match[1]!, name: match[2]! };
}

const fmt = (n: bigint) => n.toLocaleString("en-US");
const when = (ms: number) => new Date(ms).toISOString();

function requireEnv(): MoietyEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  return env.env;
}

function requireDeployment(env: MoietyEnv): Deployment {
  const path = deploymentPath(env.networkName);
  const deployment = loadDeployment(path);
  if (deployment === null) throw new Error(`No deployment at ${path}. Run: just deploy`);
  checkDeployment(deployment);
  return deployment;
}

/** On a devnet, keep the wallet funded from the faucet. */
async function fundOnDevnet(provider: ChainProvider, wallet: MeshWallet): Promise<void> {
  const address = await wallet.getChangeAddress();
  const utxos = await provider.fetchAddressUTxOs(address);
  const lovelace = utxos.reduce(
    (t, u) => t + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
  if (lovelace >= 1_000_000_000n && utxos.length >= 2) return;
  if (await topupOnDevnet(provider, address, "10")) {
    await topupOnDevnet(provider, address, "10000");
    console.log(`Funded ${address.slice(0, 24)}… from the devnet faucet.`);
  }
}

async function submit(provider: ChainProvider, wallet: MeshWallet, built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, await wallet.getChangeAddress());
  return built.txHash;
}

async function session() {
  const env = requireEnv();
  const deployment = requireDeployment(env);
  const { provider, network, wallet, moiety } = await connect(env, deployment);
  await fundOnDevnet(provider, wallet);
  return { env, deployment, provider, network, wallet, moiety: moiety! };
}

async function deploy(values: Record<string, string | undefined>): Promise<void> {
  const env = requireEnv();
  const { provider, network, wallet } = await connect(env);
  await fundOnDevnet(provider, wallet);
  const address = await wallet.getChangeAddress();
  // Defaults: short windows on a devnet, realistic ones elsewhere.
  const devnet = env.networkName === "devnet";
  const params: ProtocolParams = {
    paused: false,
    feeBps: Number(int(values["fee-bps"] ?? "200", "--fee-bps")),
    creationFee: int(values["creation-fee"] ?? "2000000", "--creation-fee"),
    treasury: values.treasury ?? address,
    bond: int(values.bond ?? "10000000", "--bond"),
    liveness: seconds(values.liveness, devnet ? 60 : 7_200, "--liveness"),
    // At least a court poll (deploy-court's draft + voting + tally) plus a liveness.
    courtWindow: seconds(values["court-window"], devnet ? 300 : 432_000, "--court-window"),
    minClaimWindow: seconds(values["min-claim-window"], devnet ? 60 : 604_800, "--min-claim-window"),
  };
  // A delay between proposing and applying a change gives users time to react.
  const applyDelay = seconds(values["apply-delay"], devnet ? 10 : 600, "--apply-delay");

  const launch = await buildLaunchSettings({
    provider,
    network,
    networkName: env.networkName,
    wallet,
    params,
    applyDelay,
  });
  console.log(`Launching Settings (fee ${params.feeBps} bps, creation fee ${fmt(params.creationFee)})…`);
  console.log(`  tx: ${await submit(provider, wallet, launch.built)}`);
  const path = deploymentPath(env.networkName);
  saveDeployment(launch.deployment, path);

  const publish = await buildPublishReferenceScripts({ provider, network, wallet, deployment: launch.deployment });
  console.log("Publishing reference scripts…");
  console.log(`  tx: ${await submit(provider, wallet, publish.built)}`);
  saveDeployment(publish.deployment, path);

  const d = publish.deployment;
  console.log(`Deployed to ${env.networkName}; recorded in ${path}`);
  console.log(`  settings NFT  ${d.settings.policyId}.${d.settings.tokenName}`);
  for (const name of SCRIPT_NAMES) console.log(`  ${name.padEnd(13)} ${d.scripts[name].hash}`);
}

async function deployCourt(values: Record<string, string | undefined>): Promise<void> {
  const { env, deployment, provider, network, wallet, moiety } = await session();
  const devnet = env.networkName === "devnet";
  const path = deploymentPath(env.networkName);
  const input = { provider, network, wallet };
  let current: Deployment;
  if (deployment.resolver) {
    // A court launched earlier whose later steps never finished (a refused or
    // interrupted transaction): pick up where the record stops.
    if (deployment.dao?.seat) throw new Error("This deployment already has a court, a resolver and a court seat");
    console.log(`Resuming the court deployment recorded in ${path}`);
    current = await recoverResolutionReferences(provider, deployment);
    saveDeployment(current, path);
  } else {
    const config: DaoConfig = {
      thresholds: {
        create: int(values.create ?? "1000", "--create"),
        cosign: int(values.cosign ?? "1", "--cosign"),
        accept: int(values.accept ?? "1000", "--accept"),
        vote: int(values.vote ?? "1", "--vote"),
        execute: int(values.execute ?? "1000", "--execute"),
      },
      timings: {
        draftLength: seconds(values.draft, devnet ? 60 : 86_400, "--draft"),
        votingLength: seconds(values.voting, devnet ? 60 : 172_800, "--voting"),
        tallyLength: seconds(values.tally, devnet ? 60 : 86_400, "--tally"),
      },
    };
    const settings = await moiety.settings();
    const needed = pollLength(config.timings) + settings.params.liveness;
    if (settings.params.courtWindow < needed) {
      throw new Error(
        `Moiety's court_window (${settings.params.courtWindow / 1000}s) is shorter than a poll plus a liveness ` +
          `(${needed / 1000}s): raise it (pause/propose) or shorten the DAO phases.`,
      );
    }
    const launch = await buildCourtLaunch({
      ...input,
      deployment,
      config,
      applyDelay: seconds(values["apply-delay"], devnet ? 10 : 600, "--apply-delay"),
      tokenMintableUntil: (await moiety.now()) + seconds(values["token-window"], devnet ? 3_600 : 86_400, "--token-window"),
    });
    console.log(`Launching the court's DAO Settings: ${await submit(provider, wallet, launch.built)}`);
    current = launch.deployment;
    saveDeployment(current, path);
  }
  for (let next = await buildResolutionPublish({ ...input, deployment: current }); next; ) {
    console.log(`Publishing court reference scripts: ${await submit(provider, wallet, next.built)}`);
    current = next.deployment;
    saveDeployment(current, path);
    next = await buildResolutionPublish({ ...input, deployment: current });
  }
  const registered = await registeredWithdrawals(provider, current);
  if (registered === "none") {
    const registration = await buildResolutionRegistration({ ...input, deployment: current });
    console.log(`Registering the resolver's and courts' stake credentials: ${await submit(provider, wallet, registration.built)}`);
    current = registration.deployment;
    saveDeployment(current, path);
  } else if (registered === "some") {
    throw new Error("Only some of the resolver's and courts' stake credentials are registered: register the rest by hand");
  }
  const minted = int(values.mint ?? "1000000", "--mint");
  const address = await wallet.getChangeAddress();
  const t = current.dao!.token;
  const held = quantityOfAll(await provider.fetchAddressUTxOs(address), t.policy + t.name);
  if (minted > 0n && held === 0n) {
    const built = await buildCourtTokenMint({ ...input, deployment: current, recipients: [{ address, quantity: minted }] });
    console.log(`Minted ${fmt(minted)} demo court tokens to your wallet: ${await submit(provider, wallet, built)}`);
  }
  console.log(`Court deployed; recorded in ${path}`);
  console.log(`  court        yes ${current.court!.yesWins.hash} / no ${current.court!.noWins.hash} / invalid ${current.court!.invalid.hash}`);
  console.log(`  DAO          proposal ${current.dao!.proposal.hash}`);
  console.log(`  court token  ${t.policy}.${t.name} (demo token: mintable until ${when(t.mintableUntil)})`);
  if (values.seat === "0") {
    console.log("  no court seat (--seat 0): disputes need DAO stake of their own until `just open-seat`");
  } else if (minted > 0n || held > 0n) {
    const next = await connect(env, current);
    await openSeat(env, provider, wallet, next.moiety!, values.seat);
  } else {
    console.log("  next: just open-seat --seat <tokens>  (the court seat lets anyone dispute without DAO stake)");
  }
}

/** Sum of one asset over a set of UTxOs. */
function quantityOfAll(utxos: { output: { amount: { unit: string; quantity: string }[] } }[], unit: string): bigint {
  return utxos.reduce((t, u) => t + BigInt(u.output.amount.find((a) => a.unit === unit)?.quantity ?? "0"), 0n);
}

/**
 * Whether the resolver's and the three courts' withdrawal scripts are
 * registered: "all", "none" or "some". A provider that cannot find an account
 * reports it as unregistered.
 */
async function registeredWithdrawals(provider: ChainProvider, deployment: Deployment): Promise<"all" | "none" | "some"> {
  const hashes = [deployment.resolver!, deployment.court!.yesWins, deployment.court!.noWins, deployment.court!.invalid].map((s) => s.hash);
  const states = await Promise.all(
    hashes.map(async (hash) => {
      const reward = serializeRewardAddress(hash, true, deployment.networkId as 0 | 1);
      try {
        return (await provider.fetchAccountInfo(reward)).active === true;
      } catch {
        return false;
      }
    }),
  );
  const count = states.filter(Boolean).length;
  return count === 0 ? "none" : count === states.length ? "all" : "some";
}

/**
 * Open the court seat: seed it (a plain ada UTxO at the resolver's address),
 * then spend the seed into a DAO stake position owned by the resolver holding
 * the wallet's court tokens (default: the larger of the create and accept
 * thresholds, so the seat's polls go to voting at once).
 */
async function openSeat(
  env: MoietyEnv,
  provider: ChainProvider,
  wallet: MeshWallet,
  moiety: Moiety,
  seat: string | undefined,
): Promise<void> {
  const deployment = moiety.deployment;
  if (!deployment.resolver) throw new Error("No optimistic resolver deployed: run deploy-court first");
  if (deployment.dao?.seat) throw new Error(`This deployment already has a court seat (${deployment.dao.seat.name})`);
  const t = (await moiety.daoSettings()).thresholds;
  const amount = seat ? int(seat, "--seat") : [t.create, t.accept, t.cosign].reduce((a, b) => (a > b ? a : b));
  const network = await resolveNetwork(env, provider);
  const input = { provider, network, wallet, deployment };
  if ((await seatSeeds(provider, deployment)).length === 0) {
    console.log(`Seeding the court seat: ${await submit(provider, wallet, await buildSeatSeed(input))}`);
  }
  const { built, deployment: next } = await buildSeatOpening({ ...input, amount });
  console.log(`Opened the court seat with ${fmt(amount)} court tokens: ${await submit(provider, wallet, built)}`);
  const path = deploymentPath(env.networkName);
  saveDeployment(next, path);
  console.log(`  seat ${next.dao!.seat!.name}; recorded in ${path}`);
}

/** After `waitFor`, run `step`; print what is being waited for. */
async function at(provider: ChainProvider, time: number, what: string): Promise<void> {
  if ((await chainTime(provider)) < time) {
    console.log(`Waiting until ${when(time)} (${what})…`);
    await waitUntil(provider, time + 1000);
  }
}

async function closePoll(name: string): Promise<void> {
  const { provider, wallet, moiety } = await session();
  let poll = await moiety.poll(name);
  const phases = pollPhases(poll.datum);
  if (poll.datum.status.kind === "Draft") {
    throw new Error(`The poll is still a draft until ${when(phases.draftEnd)}: accept it (enough cosigning stake) first`);
  }
  if (poll.datum.status.kind === "Voting") {
    await at(provider, phases.votingEnd, "voting ends");
    console.log(`Voting ended: ${await submit(provider, wallet, await moiety.endVoting(name))}`);
    poll = await moiety.poll(name);
  }
  const votes = await listVotes(provider, moiety.deployment, name);
  if (votes.length > 0) {
    console.log(`Tallied ${votes.length} vote(s): ${await submit(provider, wallet, await moiety.tally(name))}`);
  }
  await at(provider, phases.tallyEnd, "the tally window closes");
  const { built, ruling } = await moiety.closePoll(name);
  console.log(`Poll closed: ${await submit(provider, wallet, built)}`);
  console.log(ruling ? `  ruling ${ruling}: the court's receipt is minted` : "  no ruling (no strict winner above the execute threshold)");
}

async function setPaused(paused: boolean): Promise<void> {
  const { env, provider, wallet, moiety } = await session();
  const state = await moiety.settings();
  if (state.params.paused === paused && state.pending === null) {
    console.log(`Already paused = ${paused}.`);
    return;
  }
  let applyAfter: number;
  if (state.pending?.params.paused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const proposal = await moiety.proposeParams({ paused }, env.networkName === "devnet" ? 20_000 : undefined);
    console.log(`Proposed paused = ${paused}: ${await submit(provider, wallet, proposal.built)}`);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${when(applyAfter)} to apply…`);
  await waitUntil(provider, applyAfter);
  console.log(`Applied: ${await submit(provider, wallet, await moiety.applyParams())}`);
}

async function status(market?: string): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
    return;
  }
  const loaded = loadEnv();
  if (!loaded.ok) {
    console.log("To reach a chain, set (see .env.example):");
    for (const key of loaded.missing) console.log(`  - ${key}`);
    return;
  }
  const env = loaded.env;
  const path = deploymentPath(env.networkName);
  const deployment = loadDeployment(path);
  console.log(`Network: ${env.networkName} (${env.provider.kind})`);
  if (deployment === null) {
    console.log(`No deployment at ${path}. Run: just deploy`);
    return;
  }
  checkDeployment(deployment);
  const provider = createProvider(env.provider);
  const settings = await fetchSettings(provider, deployment.settings, deployment.networkId).catch(() => null);
  if (settings === null) {
    console.log(`The Settings UTxO of ${path} is not on chain (a restarted devnet?). Run: just deploy`);
    return;
  }
  const p = settings.params;
  console.log(
    `Settings: paused=${p.paused} fee=${p.feeBps}bps creation_fee=${fmt(p.creationFee)} bond=${fmt(p.bond)} ` +
      `liveness=${p.liveness / 1000}s court_window=${p.courtWindow / 1000}s ` +
      `min_claim_window=${p.minClaimWindow / 1000}s apply_delay=${deployment.settings.applyDelay / 1000}s`,
  );
  console.log(`  treasury ${p.treasury}`);
  if (settings.pending) console.log(`  pending change, apply after ${when(settings.pending.applyAfter)}`);
  for (const name of SCRIPT_NAMES) {
    const s = deployment.scripts[name];
    console.log(`  ${name.padEnd(7)} ${s.hash}  ref ${s.reference ? refString(s.reference) : "-"}`);
  }

  const now = await chainTime(provider);
  const markets = (await listMarkets(provider, deployment)).filter(
    (m) => market === undefined || m.id === market,
  );
  console.log(`Markets (${markets.length}):`);
  for (const m of markets) {
    const d = m.datum;
    const total = await vaultTotal(provider, deployment, m);
    const book = await orderBook(provider, deployment, m.id);
    console.log(`  ${m.id}  ${marketPhase(d, now)}${d.outcome ? ` (${d.outcome})` : ""}`);
    console.log(
      `    unit ${fmt(d.unit)} ${d.collateral.policy ? `${d.collateral.policy}.${d.collateral.name}` : "lovelace"}, ` +
        `fee ${d.feeBps}bps, close ${when(d.closeTime)}, resolve by ${when(d.resolveDeadline)}, ` +
        `claim by ${when(d.claimDeadline)}`,
    );
    console.log(`    vaults: ${fmt(total.collateral)} in ${total.vaults} UTxO(s)`);
    for (const o of [...book.bids, ...book.asks]) {
      console.log(
        `    ${o.datum.kind.padEnd(3)} ${o.datum.side.padEnd(3)} ${fmt(o.available)} @ ${fmt(o.datum.price)}  ${refString(o.ref)}`,
      );
    }
    for (const a of await listAssertions(provider, deployment, m.id)) {
      const court = await courtStatus(provider, deployment, a);
      const detail =
        court.stage === "ruled"
          ? `ruled ${court.ruling}`
          : court.stage === "draft" || court.stage === "voting" || court.stage === "tally"
            ? `poll ${court.poll.name} ${court.stage}, tally ends ${when(court.phases.tallyEnd)}`
            : court.stage === "undisputed"
              ? `undisputed, liveness ends ${when(a.datum.livenessEnd)}`
              : court.stage;
      console.log(`    assertion ${a.datum.outcome} by ${a.datum.proposer.slice(0, 20)}… ${refString(a.ref)}: ${detail}`);
    }
  }
  if (deployment.dao) {
    const t = deployment.dao.timings;
    console.log(
      `Court: resolver ${deployment.resolver!.hash}; DAO phases ${t.draftLength / 1000}/${t.votingLength / 1000}/` +
        `${t.tallyLength / 1000}s; demo court token ${deployment.dao.token.policy}.${deployment.dao.token.name}`,
    );
    const seat = await findSeat(provider, deployment);
    console.log(
      seat
        ? `  court seat ${seat.name}: ${fmt(seat.stake)} court tokens, ${seat.datum.locks.length} lock(s)`
        : "  no court seat yet (just open-seat): disputes need --own stake",
    );
  }
  if (env.mnemonic !== null) {
    const { moiety } = await connect(env, deployment);
    const address = await moiety!.address();
    console.log(`Wallet ${address}`);
    for (const pos of await moiety!.positions()) {
      console.log(`  ${pos.market}: ${fmt(pos.yes)} YES, ${fmt(pos.no)} NO`);
    }
  }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "fee-bps": { type: "string" },
      "creation-fee": { type: "string" },
      treasury: { type: "string" },
      bond: { type: "string" },
      liveness: { type: "string" },
      "court-window": { type: "string" },
      "min-claim-window": { type: "string" },
      "apply-delay": { type: "string" },
      draft: { type: "string" },
      voting: { type: "string" },
      tally: { type: "string" },
      create: { type: "string" },
      cosign: { type: "string" },
      accept: { type: "string" },
      vote: { type: "string" },
      execute: { type: "string" },
      mint: { type: "string" },
      "token-window": { type: "string" },
      seat: { type: "string" },
      own: { type: "boolean" },
      question: { type: "string" },
      doc: { type: "string" },
      "close-at": { type: "string" },
      unit: { type: "string" },
      collateral: { type: "string" },
      close: { type: "string" },
      "resolve-window": { type: "string" },
      "claim-window": { type: "string" },
      resolver: { type: "string" },
      expires: { type: "string" },
      watch: { type: "string" },
      dry: { type: "boolean" },
      yes: { type: "string" },
      no: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || command === "help") {
    console.log(USAGE);
    return;
  }

  switch (command) {
    case undefined:
    case "status":
      return status(args[0]);
    case "deploy":
      return deploy(values as Record<string, string | undefined>);
    case "deploy-court":
      return deployCourt(values as Record<string, string | undefined>);
    case "open-seat": {
      const { env, provider, wallet, moiety } = await session();
      return openSeat(env, provider, wallet, moiety, values.seat);
    }
    case "seat-deposit": {
      const { provider, wallet, moiety } = await session();
      const amount = int(args[0], "tokens");
      console.log(`Deposited ${fmt(amount)} court tokens to the seat: ${await submit(provider, wallet, await moiety.depositToSeat(amount))}`);
      return;
    }
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    case "create-market": {
      if (!values.question && !values.doc) throw new Error("create-market needs --question <text> or --doc <question.json>");
      const { provider, wallet, moiety } = await session();
      const [now, settings] = await Promise.all([moiety.now(), moiety.settings()]);
      const least = minimumWindows(settings.params);
      let closeTime = now + seconds(values.close, 3600, "--close");
      if (values["close-at"]) {
        closeTime = Date.parse(values["close-at"]);
        if (!Number.isFinite(closeTime) || closeTime <= now) throw new Error("--close-at must be an ISO time in the future");
      }
      // The published document names the market's own close time.
      const document = values.doc
        ? canonicalJson({ ...JSON.parse(readFileSync(values.doc, "utf8")), closes: new Date(closeTime).toISOString() })
        : undefined;
      const questionText = document ?? values.question!;
      const resolveWindow = values["resolve-window"]
        ? seconds(values["resolve-window"], 0, "--resolve-window")
        : Math.max(86_400_000, least.resolve + 3_600_000);
      const claimWindow = values["claim-window"]
        ? seconds(values["claim-window"], 0, "--claim-window")
        : Math.max(2_592_000_000, least.claim);
      const resolveDeadline = closeTime + resolveWindow;
      const claimDeadline = resolveDeadline + claimWindow;
      let resolver: Credential;
      if (values.resolver === "optimistic") {
        if (!moiety.deployment.resolver) throw new Error("No optimistic resolver deployed: run deploy-court first");
        resolver = { kind: "script", hash: moiety.deployment.resolver.hash };
      } else {
        resolver = values.resolver ? { kind: "key", hash: values.resolver } : await moiety.keyCredential();
      }
      const { built, marketId } = await moiety.createMarket(
        {
        question: questionHash(questionText),
        collateral: parseAsset(values.collateral ?? "lovelace"),
        unit: int(values.unit ?? "2000000", "--unit"),
        closeTime,
        resolveDeadline,
        claimDeadline,
        resolver,
        },
        { document },
      );
      console.log(`Market ${marketId} created: ${await submit(provider, wallet, built)}`);
      const shown = document ? (JSON.parse(document) as { question?: string }).question : values.question;
      console.log(`  question hash ${questionHash(questionText)} ("${shown}")${document ? ", document published (label 674)" : ""}`);
      console.log(`  closes ${when(closeTime)}, resolve by ${when(resolveDeadline)}, claim by ${when(claimDeadline)}`);
      return;
    }
    case "mint":
    case "burn": {
      const [market, sets] = args;
      if (!market) throw new Error(`usage: ${command} <market> <sets>`);
      const { provider, wallet, moiety } = await session();
      const n = int(sets, "sets");
      const built = command === "mint" ? await moiety.mintSets(market, n) : await moiety.burnSets(market, n);
      console.log(`${command === "mint" ? "Minted" : "Burned"} ${n} set(s): ${await submit(provider, wallet, built)}`);
      return;
    }
    case "place-order": {
      const [market, side, kind, quantity, price] = args;
      if (!market) throw new Error("usage: place-order <market> <yes|no> <bid|ask> <quantity> <price>");
      const { provider, wallet, moiety } = await session();
      const { closeTime } = (await moiety.market(market)).datum;
      // Orders expire at the market's close by default (a horizon never runs
      // past it), so nobody fills them once the outcome may be known.
      const expires = values.expires
        ? Math.min((await moiety.now()) + seconds(values.expires, 0, "--expires"), closeTime)
        : closeTime;
      const built = await moiety.placeOrder({
        market,
        side: pick(SIDES, side, "side"),
        kind: pick(KINDS, kind, "kind"),
        quantity: int(quantity, "quantity"),
        price: int(price, "price"),
        expires,
      });
      const txHash = await submit(provider, wallet, built);
      const order = built.outputs.find((o) => o.label === "order")!;
      console.log(`Order placed: ${refString(order)} (tx ${txHash})`);
      return;
    }
    case "fill": {
      const [ref, quantity] = args;
      if (!ref) throw new Error("usage: fill <txHash#index> <quantity>");
      const { provider, wallet, moiety } = await session();
      const built = await moiety.fill(parseRef(ref), int(quantity, "quantity"));
      const txHash = await submit(provider, wallet, built);
      console.log(`Filled; the order continues at ${refString(built.outputs.find((o) => o.label === "order")!)} (tx ${txHash})`);
      return;
    }
    case "cancel": {
      if (!args[0]) throw new Error("usage: cancel <txHash#index>");
      const { provider, wallet, moiety } = await session();
      console.log(`Cancelled: ${await submit(provider, wallet, await moiety.cancel(parseRef(args[0])))}`);
      return;
    }
    case "match": {
      const [yes, no, quantity] = args;
      if (!yes || !no) throw new Error("usage: match <yesBid> <noBid> <quantity>");
      const { provider, wallet, moiety } = await session();
      const built = await moiety.matchBids(parseRef(yes), parseRef(no), int(quantity, "quantity"));
      console.log(`Matched: ${await submit(provider, wallet, built)}`);
      for (const label of ["yes-bid", "no-bid"]) {
        const out = built.outputs.find((o) => o.label === label)!;
        console.log(`  ${label} continues at ${refString(out)}`);
      }
      return;
    }
    case "match-all": {
      const { provider, wallet, moiety } = await session();
      const every = values.watch ? seconds(values.watch, 0, "--watch") : 0;
      for (;;) {
        const found = await moiety.crossings();
        if (found.length === 0) console.log(`${new Date().toISOString()} no crossing bids`);
        for (const c of found) {
          if (values.dry) {
            console.log(
              `Crossing on ${c.market}: YES bid ${refString(c.yes.ref)} + NO bid ${refString(c.no.ref)}, ` +
                `${c.quantity} set(s), surplus ${fmt(c.surplus)}`,
            );
            continue;
          }
          try {
            const built = await moiety.matchBids(c.yes.ref, c.no.ref, c.quantity);
            const txHash = await submit(provider, wallet, built);
            console.log(`Matched ${c.quantity} set(s) on ${c.market}, keeping ${fmt(c.surplus)}: ${txHash}`);
          } catch (err) {
            // Another keeper may have taken the pair first; the next pass sees the new book.
            console.log(`Not matched on ${c.market}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (every <= 0) return;
        await new Promise((done) => setTimeout(done, every));
      }
    }
    case "resolve": {
      const [market, outcome] = args;
      if (!market) throw new Error("usage: resolve <market> <yes|no|invalid>");
      const { provider, wallet, moiety } = await session();
      const built = await moiety.resolve(market, pick(OUTCOMES, outcome, "outcome"));
      console.log(`Resolved: ${await submit(provider, wallet, built)}`);
      return;
    }
    case "redeem": {
      const [market] = args;
      if (!market) throw new Error("usage: redeem <market> [--yes N] [--no N]");
      const { provider, wallet, moiety } = await session();
      const amounts = {
        yes: values.yes === undefined ? undefined : int(values.yes, "--yes"),
        no: values.no === undefined ? undefined : int(values.no, "--no"),
      };
      const { built, payout, fee, net } = await moiety.redeem(market, amounts);
      console.log(`Redeemed: ${await submit(provider, wallet, built)}`);
      console.log(`  payout ${fmt(payout)}, fee kept ${fmt(fee)}, received ${fmt(net)}`);
      return;
    }
    case "sweep": {
      if (!args[0]) throw new Error("usage: sweep <market>");
      const { provider, wallet, moiety } = await session();
      console.log(`Swept to the treasury: ${await submit(provider, wallet, await moiety.sweep(args[0]))}`);
      return;
    }
    case "stake": {
      const { provider, wallet, moiety } = await session();
      const amount = int(args[0], "amount");
      console.log(`Staked ${fmt(amount)} court tokens: ${await submit(provider, wallet, await moiety.stake(amount))}`);
      return;
    }
    case "assert": {
      const [market, outcome] = args;
      if (!market) throw new Error("usage: assert <market> <yes|no|invalid>");
      const { provider, wallet, moiety } = await session();
      const { built } = await moiety.assert(market, pick(OUTCOMES, outcome, "outcome"));
      const txHash = await submit(provider, wallet, built);
      const out = built.outputs.find((o) => o.label === "assertion")!;
      const datum = (await moiety.assertion(out)).datum;
      console.log(`Asserted (tx ${txHash}): ${refString(out)}`);
      console.log(`  disputes accepted until ${when(datum.livenessEnd)}; then anyone can finalize it`);
      return;
    }
    case "finalize":
    case "withdraw-assertion": {
      if (!args[0]) throw new Error(`usage: ${command} <assertion txHash#index>`);
      const { provider, wallet, moiety } = await session();
      const ref = parseRef(args[0]);
      const built = command === "finalize" ? await moiety.finalize(ref) : await moiety.withdrawAssertion(ref);
      console.log(`${command} done: ${await submit(provider, wallet, built)}`);
      return;
    }
    case "dispute": {
      if (!args[0]) throw new Error("usage: dispute <assertion txHash#index> [--own]");
      const { provider, wallet, moiety } = await session();
      const { built, poll } = await moiety.dispute(parseRef(args[0]), { own: values.own === true });
      console.log(`Disputed; court poll ${poll} opened ${values.own ? "from your stake" : "by the court seat"}: ${await submit(provider, wallet, built)}`);
      console.log(`  the assertion continues at ${refString(built.outputs.find((o) => o.label === "assertion")!)}`);
      const opened = await moiety.poll(poll);
      if (opened.datum.status.kind === "Draft" && opened.datum.status.cosigningStake >= opened.datum.thresholds.accept) {
        console.log(`Accepted for voting: ${await submit(provider, wallet, await moiety.acceptPoll(poll))}`);
      } else {
        console.log("  it needs cosigning stake up to the accept threshold before voting opens");
      }
      const phases = pollPhases(opened.datum);
      console.log(`  voting until ${when(phases.votingEnd)}, tally until ${when(phases.tallyEnd)}`);
      return;
    }
    case "vote": {
      const [poll, ruling] = args;
      if (!poll) throw new Error("usage: vote <poll> <yes|no|invalid>");
      const { provider, wallet, moiety } = await session();
      const built = await moiety.vote(poll, pick(OUTCOMES, ruling, "ruling"));
      console.log(`Voted: ${await submit(provider, wallet, built)}`);
      return;
    }
    case "close-poll":
      if (!args[0]) throw new Error("usage: close-poll <poll>");
      return closePoll(args[0]);
    case "rule": {
      if (!args[0]) throw new Error("usage: rule <assertion txHash#index>");
      const { provider, wallet, moiety } = await session();
      const { built, ruling } = await moiety.rule(parseRef(args[0]));
      console.log(`Ruled ${ruling}; the market is resolved: ${await submit(provider, wallet, built)}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}".\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err));
  // MOIETY_DEBUG=1 prints where it failed.
  if (process.env.MOIETY_DEBUG) {
    console.error(err instanceof Error ? err.stack : new Error("trace").stack);
    const cause = (err as { cause?: unknown })?.cause;
    if (cause !== undefined) console.error("cause:", typeof cause === "string" ? cause : JSON.stringify(cause, null, 1).slice(0, 4000));
  }
  process.exit(1);
});
