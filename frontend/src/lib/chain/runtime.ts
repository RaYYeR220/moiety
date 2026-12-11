// Everything in the browser that needs Mesh and the Moiety SDK. Components
// load this module on demand (`await import(...)`), so pages that only show
// content never download the transaction stack.

import {
  BrowserWallet,
  type BuiltTx,
  MeshWallet,
  message,
  toMeshUtxo,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  type AssertionRef,
  courtStatus,
  createMarketParts,
  type Deployment,
  fetchSettings,
  marketIdFromSeed,
  type MarketTerms,
  Moiety,
  type OutRef,
  paymentKeyHash,
  type Position,
  positionsOf,
} from "moiety-off-chain";

import type { AppConfig } from "../types";
import { buildNetwork, chainGet, chainProvider } from "./provider";
import { assetHistory, supplyFrom } from "./questions";

export { buildNetwork, chainGet, chainProvider } from "./provider";
export { readProtocol } from "./read";
export { bests, bookOf } from "./book";
export { mintTxOf, readQuestion, rememberQuestion } from "./questions";
export { marketPhase, settlementOutcome } from "moiety-off-chain";

/** The live Settings values (what new markets snapshot), or null when they cannot be read. */
export async function settingsOf(deployment: Deployment) {
  try {
    return await fetchSettings(chainProvider(), deployment.settings, deployment.networkId);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- wallets

export type WalletKind = "cip30" | "demo";

export type ConnectedWallet = {
  kind: WalletKind;
  /** CIP-30 id (window.cardano key) or "demo". */
  id: string;
  name: string;
  icon: string | null;
  wallet: TxWallet & { getUtxos?: () => Promise<unknown>; getChangeAddress(): Promise<string> };
  address: string;
  keyHash: string;
  networkId: number;
};

export type InstalledWallet = { id: string; name: string; icon: string };

export function installedWallets(): InstalledWallet[] {
  try {
    return BrowserWallet.getInstalledWallets().map((w) => ({ id: w.id, name: w.name, icon: w.icon }));
  } catch {
    return [];
  }
}

export async function connectCip30(id: string): Promise<ConnectedWallet> {
  const wallet = await BrowserWallet.enable(id);
  const [networkId, address] = await Promise.all([wallet.getNetworkId(), wallet.getChangeAddress()]);
  const meta = installedWallets().find((w) => w.id === id);
  return {
    kind: "cip30",
    id,
    name: meta?.name ?? id,
    icon: meta?.icon ?? null,
    wallet: wallet as unknown as ConnectedWallet["wallet"],
    address,
    keyHash: paymentKeyHash(address),
    networkId,
  };
}

const DEMO_KEY = "moiety.demo-wallet.v1";

/** The demo wallet's words, made on first use and kept in this browser. */
export function demoWords(): string[] {
  const saved = localStorage.getItem(DEMO_KEY);
  if (saved) {
    const words = saved.trim().split(/\s+/);
    if (words.length >= 12) return words;
  }
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  localStorage.setItem(DEMO_KEY, words.join(" "));
  return words;
}

export const forgetDemoWallet = () => localStorage.removeItem(DEMO_KEY);

export async function connectDemo(): Promise<ConnectedWallet> {
  const provider = chainProvider();
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: demoWords() },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return {
    kind: "demo",
    id: "demo",
    name: "Demo wallet",
    icon: null,
    wallet: wallet as unknown as ConnectedWallet["wallet"],
    address,
    keyHash: paymentKeyHash(address),
    networkId: 0,
  };
}

/** The wallet's UTxOs: its own view when it has one, else its change address's. */
export async function walletUtxos(w: ConnectedWallet): Promise<UTxO[]> {
  if (w.kind === "cip30" && typeof w.wallet.getUtxos === "function") {
    try {
      const utxos = (await w.wallet.getUtxos()) as UTxO[];
      if (Array.isArray(utxos)) return utxos;
    } catch {
      // fall back to the address
    }
  }
  return chainProvider().fetchAddressUTxOs(w.address);
}

export type Holdings = { lovelace: bigint; positions: Position[]; utxos: number };

export async function holdings(w: ConnectedWallet, deployment: Deployment | null): Promise<Holdings> {
  const utxos = await walletUtxos(w);
  let lovelace = 0n;
  for (const u of utxos) for (const a of u.output.amount) if (a.unit === "lovelace") lovelace += BigInt(a.quantity);
  return { lovelace, positions: deployment ? positionsOf(deployment, utxos) : [], utxos: utxos.length };
}

// ---------------------------------------------------------------- the client

const clients = new WeakMap<object, Moiety>();

/** The Moiety client for a connected wallet. */
export async function client(config: AppConfig, w: ConnectedWallet): Promise<Moiety> {
  const hit = clients.get(w.wallet);
  if (hit) return hit;
  if (!config.deployment) throw new Error(config.deploymentProblem ?? "No deployment");
  const network = await buildNetwork(config.network);
  const moiety = new Moiety({ provider: chainProvider(), network, wallet: w.wallet, deployment: config.deployment });
  clients.set(w.wallet, moiety);
  return moiety;
}

/** The built transaction of an SDK call that returns either a BuiltTx or `{ built, ... }`. */
export function builtOf(result: unknown): BuiltTx {
  if (result && typeof result === "object" && "built" in result) return (result as { built: BuiltTx }).built;
  return result as BuiltTx;
}

/**
 * Call a resolution method of the client by name. The resolution API is
 * evolving, so the call is checked at run time rather than bound to one
 * signature.
 */
export async function resolution(moiety: Moiety, method: string, ...args: unknown[]): Promise<BuiltTx> {
  const fn = (moiety as unknown as Record<string, unknown>)[method];
  if (typeof fn !== "function") throw new Error(`This build of the Moiety SDK has no ${method}()`);
  return builtOf(await (fn as (...a: unknown[]) => Promise<unknown>).apply(moiety, args));
}

/** The payer's largest lovelace-only UTxO: it seeds a new market's id. */
function pickSeed(utxos: readonly UTxO[]): UTxO {
  const plain = utxos.filter((u) => u.output.amount.every((a) => a.unit === "lovelace"));
  const pool = plain.length > 0 ? plain : utxos;
  const lovelace = (u: UTxO) => BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
  const seed = [...pool].sort((a, b) => (lovelace(b) > lovelace(a) ? 1 : -1))[0];
  if (!seed) throw new Error("The wallet has no UTxOs: fund it first");
  return seed;
}

/**
 * Create a market and publish its question document in the same
 * transaction, as a CIP-20 message (label 674). The SDK's createMarket builds
 * the same market parts; this adds the message part next to them.
 */
export async function buildCreateMarket(
  moiety: Moiety,
  terms: MarketTerms,
  documentText: string,
): Promise<{ built: BuiltTx; marketId: string }> {
  const [settings, payer, cpus, now] = await Promise.all([
    moiety.settings(),
    moiety.builder.readPayer(moiety.wallet),
    moiety.coinsPerUtxoSize(),
    moiety.now(),
  ]);
  const seed = pickSeed(payer.utxos.map((u) => toMeshUtxo(u)));
  const parts = createMarketParts({
    deployment: moiety.deployment,
    seed,
    settings,
    terms,
    validUntil: now + moiety.ttlMs,
    coinsPerUtxoSize: cpus,
  });
  const built = await moiety.build([...parts, message({ label: "question", text: documentText })]);
  return { built, marketId: marketIdFromSeed(seed.input) };
}

// ---------------------------------------------------------------- transactions

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until a transaction's outputs can be read. */
export async function awaitTx(txHash: string, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const seen = await chainGet<{ outputs?: unknown[] }>(`txs/${txHash}/utxos`);
      if (Array.isArray(seen?.outputs)) return;
    } catch {
      // not yet indexed
    }
    await sleep(2500);
  }
  throw new Error(`Transaction ${txHash} was not seen on chain within ${Math.round(timeoutMs / 60000)} minutes`);
}

/** Sign with the wallet that paid, submit, and return the hash. */
export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

// ---------------------------------------------------------------- reads used by pages

/** Current supply of an asset (YES or NO shares of a market), or null when the provider cannot say. */
export async function supplyOf(unit: string): Promise<bigint | null> {
  try {
    return supplyFrom(await assetHistory(unit));
  } catch {
    return null;
  }
}

type TxUtxos = {
  inputs: { address: string; tx_hash: string; output_index: number; amount: { unit: string; quantity: string }[] }[];
  outputs: { address: string; output_index: number; amount: { unit: string; quantity: string }[] }[];
};

/** The inputs and outputs of a transaction. */
export const txUtxos = (hash: string) => chainGet<TxUtxos>(`txs/${hash}/utxos`);

/** The block time of a transaction (POSIX ms), or null. */
export async function txTime(hash: string): Promise<number | null> {
  try {
    const tx = await chainGet<{ block_time?: number }>(`txs/${hash}`);
    return typeof tx?.block_time === "number" ? tx.block_time * 1000 : null;
  } catch {
    return null;
  }
}

/** The resolution trail of a resolved optimistic market: the assertion's own transactions. */
export async function resolutionTrail(
  deployment: Deployment,
  resolutionTx: string,
): Promise<{ assertTx: string | null; disputeTx: string | null; receiptTx: string | null }> {
  const none = { assertTx: null, disputeTx: null, receiptTx: null };
  const resolver = deployment.resolver?.address;
  if (!resolver) return none;
  try {
    const tx = await txUtxos(resolutionTx);
    const courts = deployment.court ? [deployment.court.yesWins, deployment.court.noWins, deployment.court.invalid].map((c) => c.address) : [];
    const receiptTx = tx.inputs.find((i) => courts.includes(i.address))?.tx_hash ?? null;
    const last = tx.inputs.find((i) => i.address === resolver && !(i as { reference?: boolean }).reference);
    if (!last) return { ...none, receiptTx };
    const before = (await txUtxos(last.tx_hash)).inputs.find((i) => i.address === resolver && !(i as { reference?: boolean }).reference);
    return before
      ? { assertTx: before.tx_hash, disputeTx: last.tx_hash, receiptTx }
      : { assertTx: last.tx_hash, disputeTx: null, receiptTx };
  } catch {
    return none;
  }
}

export const refKey = (ref: OutRef) => `${ref.txHash}#${ref.outputIndex}`;

/** Where an assertion's court stands, in a shape that does not depend on the SDK's internals. */
export type CourtView = {
  stage: "undisputed" | "unbound" | "draft" | "voting" | "tally" | "ruled" | "closed-without-ruling" | "unknown";
  poll: string | null;
  phases: { draftEnd: number; votingEnd: number; tallyEnd: number } | null;
  ruling: "YesWins" | "NoWins" | "Invalid" | null;
  receiptTx: string | null;
  /** Stake per ruling once tallied (YesWins, NoWins, Invalid). */
  tally: bigint[] | null;
  /** A draft poll: the stake cosigning it, and what it needs to open voting. */
  draft: { cosigning: bigint; accept: bigint } | null;
  /** The stake a ruling needs to win. */
  execute: bigint | null;
};

export async function courtOf(deployment: Deployment, assertion: AssertionRef): Promise<CourtView> {
  const view: CourtView = {
    stage: "unknown",
    poll: null,
    phases: null,
    ruling: null,
    receiptTx: null,
    tally: null,
    draft: null,
    execute: null,
  };
  const status = assertion.datum.status as { kind: string; court?: string | null };
  if (status.kind === "Pending") return { ...view, stage: "undisputed" };
  view.poll = status.court ?? null;
  try {
    const s = (await courtStatus(chainProvider(), deployment, assertion)) as unknown as {
      stage: string;
      poll?:
        | {
            name?: string;
            datum?: {
              status?: { kind?: string; votes?: bigint[]; cosigningStake?: bigint };
              thresholds?: { accept?: bigint; execute?: bigint };
            };
          }
        | string;
      phases?: CourtView["phases"];
      ruling?: CourtView["ruling"];
      receipt?: UTxO;
    };
    const stage = (["undisputed", "unbound", "draft", "voting", "tally", "ruled", "closed-without-ruling"] as const).find(
      (k) => k === s.stage,
    );
    view.stage = stage ?? "unknown";
    if (s.phases) view.phases = s.phases;
    if (s.ruling) view.ruling = s.ruling;
    if (s.receipt) view.receiptTx = s.receipt.input.txHash;
    const datum = typeof s.poll === "object" ? s.poll?.datum : undefined;
    const votes = datum?.status?.votes;
    if (Array.isArray(votes)) view.tally = votes.map((v) => BigInt(v));
    if (datum?.status?.kind === "Draft" && datum.thresholds?.accept !== undefined) {
      view.draft = { cosigning: BigInt(datum.status.cosigningStake ?? 0n), accept: BigInt(datum.thresholds.accept) };
    }
    if (datum?.thresholds?.execute !== undefined) view.execute = BigInt(datum.thresholds.execute);
  } catch {
    // keep what the datum says
  }
  return view;
}
