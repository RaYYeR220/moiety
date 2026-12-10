import { parseArgs } from "node:util";

import type { BuiltTx, MeshWallet } from "@meshsdk/core";

import { hasBundledBlueprint } from "./blueprint.js";
import { orderBook } from "./book.js";
import { chainTime, parseRef, refString } from "./chain.js";
import { buildLaunchSettings, buildPublishReferenceScripts } from "./client.js";
import { type AssetClass, LOVELACE, type OrderKind, type Outcome, type ProtocolParams, type Side } from "./codec.js";
import { checkDeployment, type Deployment, SCRIPT_NAMES } from "./deployment.js";
import { listMarkets, marketPhase, minimumWindows, questionHash } from "./market.js";
import {
  type ChainProvider,
  connect,
  createProvider,
  deploymentPath,
  loadDeployment,
  loadEnv,
  type MoietyEnv,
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
         [--liveness 7200] [--court-window 259200] [--min-claim-window 604800]
         [--apply-delay 600]               launch Settings + publish reference scripts
                                           (devnet defaults: 60 s windows, 10 s delay)
  pause | unpause                          propose and apply the pause flag
  create-market --question <text> [--unit 2000000] [--collateral lovelace|<policy>.<name>]
         [--close 3600] [--resolve-window <s>] [--claim-window <s>] [--resolver <keyhash>]
                                           windows default to what Settings requires, at
                                           least 1 day to resolve and 30 days to claim
  mint <market> <sets>                     mint complete sets
  burn <market> <sets>                     burn complete sets of an open market
  place-order <market> <yes|no> <bid|ask> <quantity> <price> [--expires 86400]
  fill <txHash#index> <quantity>           fill (part of) an order
  cancel <txHash#index>                    cancel your order
  match <yesBid> <noBid> <quantity>        mint-match a YES bid with a NO bid
  resolve <market> <yes|no|invalid>        record the outcome (resolver key)
  redeem <market> [--yes N] [--no N]       redeem shares of a settled market (default: all)
  sweep <market>                           after the claim deadline, vaults to the treasury`;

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
  const { provider, wallet, moiety } = await connect(env, deployment);
  await fundOnDevnet(provider, wallet);
  return { env, deployment, provider, wallet, moiety: moiety! };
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
    courtWindow: seconds(values["court-window"], devnet ? 60 : 259_200, "--court-window"),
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
      question: { type: "string" },
      unit: { type: "string" },
      collateral: { type: "string" },
      close: { type: "string" },
      "resolve-window": { type: "string" },
      "claim-window": { type: "string" },
      resolver: { type: "string" },
      expires: { type: "string" },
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
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    case "create-market": {
      if (!values.question) throw new Error("create-market needs --question <text>");
      const { provider, wallet, moiety } = await session();
      const [now, settings] = await Promise.all([moiety.now(), moiety.settings()]);
      const least = minimumWindows(settings.params);
      const closeTime = now + seconds(values.close, 3600, "--close");
      const resolveWindow = values["resolve-window"]
        ? seconds(values["resolve-window"], 0, "--resolve-window")
        : Math.max(86_400_000, least.resolve + 3_600_000);
      const claimWindow = values["claim-window"]
        ? seconds(values["claim-window"], 0, "--claim-window")
        : Math.max(2_592_000_000, least.claim);
      const resolveDeadline = closeTime + resolveWindow;
      const claimDeadline = resolveDeadline + claimWindow;
      const resolver = values.resolver
        ? { kind: "key" as const, hash: values.resolver }
        : await moiety.keyCredential();
      const { built, marketId } = await moiety.createMarket({
        question: questionHash(values.question),
        collateral: parseAsset(values.collateral ?? "lovelace"),
        unit: int(values.unit ?? "2000000", "--unit"),
        closeTime,
        resolveDeadline,
        claimDeadline,
        resolver,
      });
      console.log(`Market ${marketId} created: ${await submit(provider, wallet, built)}`);
      console.log(`  question hash ${questionHash(values.question)} ("${values.question}")`);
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
      const built = await moiety.placeOrder({
        market,
        side: pick(SIDES, side, "side"),
        kind: pick(KINDS, kind, "kind"),
        quantity: int(quantity, "quantity"),
        price: int(price, "price"),
        expires: (await moiety.now()) + seconds(values.expires, 86_400, "--expires"),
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
    default:
      throw new Error(`Unknown command "${command}".\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
