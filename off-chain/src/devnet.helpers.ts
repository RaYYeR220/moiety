import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  type MeshWallet,
  type NetworkInput,
  type PartEntry,
  type TxPart,
  TxBuilder,
  TxError,
  YaciProvider,
} from "@meshsdk/core";
import { expect } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { chainTime, flattenParts, paymentKeyHash } from "./chain.js";
import { brewMnemonic, createWallet, resolveNetwork, waitForTx } from "./node.js";

// Shared plumbing of the devnet integration tests (not part of the package:
// excluded from the build). They run only when a devnet is up (INDEXER_URL,
// set by the devnet component's `just test`) and the blueprint is bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

export const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
export const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
export const canRun = indexerUrl !== "" && hasBundledBlueprint();
/** A devnet is live but the suite cannot run: under CARDANO_INIT_REQUIRE_DEVNET that is a failure. */
export const mustFail =
  (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "" && indexerUrl !== "" && !hasBundledBlueprint();

export type Actor = { name: string; wallet: MeshWallet; address: string; key: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A provider, the devnet's network, funded wallets, and submit/refuse helpers. */
export class Devnet {
  readonly provider = new YaciProvider(indexerUrl, adminUrl);
  network!: NetworkInput;

  async init(): Promise<void> {
    this.network = await resolveNetwork(
      {
        network: "preview",
        networkName: "devnet",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: null,
      },
      this.provider,
    );
  }

  now(): Promise<number> {
    return chainTime(this.provider);
  }

  async actor(name: string): Promise<Actor> {
    const wallet = await createWallet(this.provider, 0, brewMnemonic());
    const address = await wallet.getChangeAddress();
    return { name, wallet, address, key: paymentKeyHash(address) };
  }

  /** Top up from the faucet (in ADA), retrying while it settles the last request. */
  async topup(address: string, ada: string): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        await this.provider.addressTopup(address, ada);
        return;
      } catch (err) {
        if (tries >= 5) throw err;
        await sleep(2000);
      }
    }
  }

  /** A small UTxO for collateral and a large one for each actor. */
  async fund(actors: Actor[], ada: (a: Actor) => string = () => "2000"): Promise<void> {
    for (const a of actors) {
      await this.topup(a.address, "20");
      await this.topup(a.address, ada(a));
    }
    for (const a of actors) {
      for (let tries = 0; (await this.provider.fetchAddressUTxOs(a.address)).length < 2; tries++) {
        if (tries > 60) throw new Error(`the faucet did not fund ${a.name}`);
        await sleep(1000);
      }
    }
  }

  /** Sign with every given wallet, submit, wait until the payer sees it. */
  async submit(built: BuiltTx, payer: Actor, ...others: Actor[]): Promise<string> {
    await built.sign({ signers: [payer.wallet, ...others.map((o) => o.wallet)], partial: false });
    await built.submit();
    await waitForTx(this.provider, built.txHash, payer.address);
    return built.txHash;
  }

  /**
   * The parts must fail local evaluation in a part whose label matches
   * `failing`; built without evaluation (fixed budgets), signed and
   * submitted, the node must refuse them as a failed phase-2 validation.
   */
  async expectNodeRejects(parts: PartEntry[], payer: Actor, failing: RegExp, ...others: Actor[]): Promise<string> {
    const local = new TxBuilder({ network: this.network, provider: this.provider });
    let localError: unknown;
    await local.build(parts, { payer: payer.wallet }).catch((e: unknown) => (localError = e));
    expect(TxError.is(localError, "EVALUATION_FAILED"), `local evaluation must fail: ${String(localError)}`).toBe(true);
    const failures = (localError as { details: { failures: { label?: string }[] } }).details.failures;
    expect(failures.map((f) => f.label ?? "").some((l) => failing.test(l)), JSON.stringify(failures)).toBe(true);

    const unchecked = new TxBuilder({ network: this.network, provider: this.provider, evaluator: null });
    const { params } = await unchecked.chain();
    const flat = flattenParts(parts);
    const scripted = flat.filter((p) => (p as { witness?: { type?: string } }).witness?.type === "plutus");
    const mem = ((BigInt(params.maxTxExMem) * 9n) / 10n / BigInt(scripted.length)).toString();
    const steps = ((BigInt(params.maxTxExSteps) * 9n) / 10n / BigInt(scripted.length)).toString();
    const budgeted = flat.map((p) => {
      const witness = (p as { witness?: { type?: string; redeemer?: object } }).witness;
      if (witness?.type !== "plutus") return p;
      return { ...p, witness: { ...witness, redeemer: { ...witness.redeemer, exUnits: { mem, steps } } } } as TxPart;
    });
    const built = await unchecked.build(budgeted, { payer: payer.wallet });
    await built.sign({ signers: [payer.wallet, ...others.map((o) => o.wallet)], partial: false });
    let nodeError: unknown;
    await built.submit().catch((e: unknown) => (nodeError = e));
    expect(nodeError, "the node accepted a transaction that breaks a validator rule").toBeDefined();
    const describeError = (e: unknown): string => {
      if (e === undefined || e === null) return "";
      const own = e instanceof Error ? e.message : JSON.stringify(e);
      const details = (e as { details?: unknown }).details;
      return [own, details ? JSON.stringify(details) : "", describeError((e as { cause?: unknown }).cause)].join(" | ");
    };
    const message = describeError(nodeError).replaceAll("\\", "");
    // The ledger's phase-2 verdict: a script flagged valid failed...
    expect(message).toMatch(/ValidationTagMismatch \(IsValid True\) \(FailedUnexpectedly \(PlutusFailure/);
    // ...because the validator said no, not because it ran out of budget.
    expect(message).not.toMatch(/insufficient budget|ExBudget|out of budget/i);
    const verdict = /The machine terminated[^."]*\.?/.exec(message)?.[0] ?? "";
    console.log(`  node refused (${failing.source}): ValidationTagMismatch / PlutusFailure. ${verdict}`);
    expect(await this.provider.fetchUTxOs(built.txHash).catch(() => [])).toEqual([]);
    return message;
  }
}

/** Drop the parts `match` selects and append `by` in their place. */
export function replacing(entries: PartEntry[], match: (p: TxPart) => boolean, by: PartEntry[]): PartEntry[] {
  return [...flattenParts(entries).filter((p) => !match(p)), ...by];
}

