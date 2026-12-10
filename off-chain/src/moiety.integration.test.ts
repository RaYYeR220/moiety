import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  guard,
  MeshWallet,
  mint,
  type NativeScript,
  type NetworkInput,
  output,
  type PartEntry,
  resolveNativeScriptHash,
  type TxPart,
  TxBuilder,
  TxError,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { fillOrderParts } from "./book.js";
import { chainTime, flattenParts, paymentKeyHash, quantityOf, utf8Hex } from "./chain.js";
import { buildLaunchSettings, buildPublishReferenceScripts, Moiety } from "./client.js";
import {
  type AssetClass,
  decodeTreasuryTag,
  LOVELACE,
  orderDatumToData,
  type ProtocolParams,
  tryDecode,
} from "./codec.js";
import { type Deployment, shareUnit } from "./deployment.js";
import { questionHash, resolveMarketParts } from "./market.js";
import { brewMnemonic, createWallet, resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { listVaults, mintSetsParts, redeemParts, sweepParts, vaultOutput } from "./shares.js";

// The whole Moiety lifecycle on a real local devnet (Yaci DevKit): launch
// Settings, publish reference scripts, create a lovelace market and a token
// market, mint, trade on the book (partial fills of an ask and a bid, a
// mint-match of opposite bids, a cancel), resolve YesWins, redeem winners net
// of the fee, burn losers for nothing, refund the unresolved market as
// Invalid, sweep it after its claim deadline. Five transactions that break a
// validator rule are built without local evaluation and must be refused by
// the node.
//
// Runs only when a devnet is up (INDEXER_URL, set by the devnet component's
// `just test`) and the blueprint is bundled; skips otherwise.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Moiety on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const ADA = 1_000_000n;
const UNIT_A = 2n * ADA;
const UNIT_B = 1000n;
const FEE_BPS = 200;
const STEP = 120_000;

type Actor = { name: string; wallet: MeshWallet; address: string; key: string; moiety: Moiety };

(canRun ? describe : describe.skip)("Moiety on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  let network: NetworkInput;
  let deployment: Deployment;
  let admin: Actor, alice: Actor, bob: Actor, carol: Actor, dave: Actor;
  let treasury: string;
  let tusd: AssetClass;
  let marketA: string; // lovelace collateral, resolved YesWins
  let marketB: string; // token collateral, left unresolved
  const orders: Record<string, { txHash: string; outputIndex: number }> = {};

  const now = () => chainTime(provider);
  const actor = async (name: string, wallet: MeshWallet): Promise<Actor> => {
    const address = await wallet.getChangeAddress();
    return { name, wallet, address, key: paymentKeyHash(address), moiety: undefined as never };
  };
  const withClient = (a: Actor) => {
    a.moiety = new Moiety({ provider, network, wallet: a.wallet, deployment });
  };

  /** Sign with every given wallet, submit, wait until the payer sees it. */
  async function submit(built: BuiltTx, payer: Actor, ...others: Actor[]): Promise<string> {
    await built.sign({ signers: [payer.wallet, ...others.map((o) => o.wallet)], partial: false });
    await built.submit();
    await waitForTx(provider, built.txHash, payer.address);
    return built.txHash;
  }

  const position = async (a: Actor, market: string) =>
    (await a.moiety.positions()).find((p) => p.market === market) ?? { market, yes: 0n, no: 0n };

  const vaultHoldings = async (market: string) => (await admin.moiety.vaultTotal(market)).collateral;

  const balance = async (address: string, unit: string) =>
    (await provider.fetchAddressUTxOs(address)).reduce((t, u) => t + quantityOf(u, unit), 0n);

  // ---- breaking a rule: the node must refuse the transaction

  /** Drop the parts `match` selects and append `by` in their place. */
  const replacing = (entries: PartEntry[], match: (p: TxPart) => boolean, by: PartEntry[]) => {
    const kept = flattenParts(entries).filter((p) => !match(p));
    return [...kept, ...by];
  };

  /**
   * The parts must fail local evaluation in the part labelled `failing`; built
   * without evaluation (fixed budgets), signed and submitted, the node must
   * refuse them. Returns the node's message.
   */
  async function expectNodeRejects(parts: PartEntry[], payer: Actor, failing: RegExp, ...others: Actor[]) {
    const local = new TxBuilder({ network, provider });
    let localError: unknown;
    await local.build(parts, { payer: payer.wallet }).catch((e: unknown) => (localError = e));
    expect(TxError.is(localError, "EVALUATION_FAILED"), `local evaluation must fail: ${String(localError)}`).toBe(true);
    const failures = (localError as { details: { failures: { label?: string }[] } }).details.failures;
    expect(failures.map((f) => f.label ?? "").some((l) => failing.test(l)), JSON.stringify(failures)).toBe(true);

    const unchecked = new TxBuilder({ network, provider, evaluator: null });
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
    // The ledger's phase-2 verdict: a script flagged valid failed.
    expect(message).toMatch(/ValidationTagMismatch \(IsValid True\) \(FailedUnexpectedly \(PlutusFailure/);
    // ...because the validator said no, not because it ran out of budget.
    expect(message).not.toMatch(/insufficient budget|ExBudget|out of budget/i);
    const verdict = /The machine terminated[^."]*\.?/.exec(message)?.[0] ?? "";
    console.log(`  node refused (${failing.source}): ValidationTagMismatch / PlutusFailure. ${verdict}`);
    expect(await provider.fetchUTxOs(built.txHash).catch(() => [])).toEqual([]);
    return message;
  }

  beforeAll(async () => {
    network = await resolveNetwork(
      { network: "preview", networkName: "devnet", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: null },
      provider,
    );
    const make = async (name: string) => actor(name, await createWallet(provider, 0, brewMnemonic()));
    [admin, alice, bob, carol, dave] = await Promise.all(["admin", "alice", "bob", "carol", "dave"].map(make));
    treasury = (await make("treasury")).address;
    // A small UTxO for collateral plus a large one each (Yaci tops up in ADA;
    // its faucet now and then refuses a request while the last one settles).
    const topup = async (address: string, ada: string) => {
      for (let tries = 0; ; tries++) {
        try {
          return await provider.addressTopup(address, ada);
        } catch (err) {
          if (tries >= 5) throw err;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    };
    for (const a of [admin, alice, bob, carol, dave]) {
      await topup(a.address, "20");
      await topup(a.address, a === admin ? "5000" : "2000");
    }
    for (const a of [admin, alice, bob, carol, dave]) {
      for (let tries = 0; (await provider.fetchAddressUTxOs(a.address)).length < 2; tries++) {
        if (tries > 60) throw new Error(`the faucet did not fund ${a.name}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }, 300_000);

  it("launches Settings and publishes the validators as reference scripts", async () => {
    const params: ProtocolParams = {
      paused: false,
      feeBps: FEE_BPS,
      creationFee: 3n * ADA,
      treasury,
      bond: 10n * ADA,
      // Short windows so the markets below fit in a few minutes: each market's
      // resolution window must exceed liveness + court window (3 s) and its
      // claim window last at least 30 s.
      liveness: 2_000,
      courtWindow: 1_000,
      minClaimWindow: 30_000,
    };
    const launch = await buildLaunchSettings({
      provider,
      network,
      networkName: "devnet",
      wallet: admin.wallet,
      params,
      applyDelay: 5_000,
    });
    await submit(launch.built, admin);
    const publish = await buildPublishReferenceScripts({ provider, network, wallet: admin.wallet, deployment: launch.deployment });
    await submit(publish.built, admin);
    deployment = publish.deployment;
    for (const a of [admin, alice, bob, carol, dave]) withClient(a);

    expect(await admin.moiety.settings()).toMatchObject({ params, pending: null });
    for (const name of ["market", "shares", "book"] as const) {
      const ref = deployment.scripts[name].reference!;
      const [held] = await provider.fetchUTxOs(ref.txHash, ref.outputIndex);
      expect(held?.output.address).toBe(deployment.referenceHolder.address);
      expect(held?.output.scriptHash).toBe(deployment.scripts[name].hash);
    }
  }, STEP);

  it("creates a lovelace market and a token market, paying the creation fee to the treasury", async () => {
    // A test stablecoin for market B, minted by admin and given to alice.
    const script: NativeScript = { type: "sig", keyHash: admin.key };
    tusd = { policy: resolveNativeScriptHash(script), name: utf8Hex("tUSD") };
    const minted = await new TxBuilder({ network, provider }).build(
      [
        mint.native({ script, assets: { [tusd.name]: 1_000_000n } }),
        output({ address: alice.address, value: { [tusd.policy + tusd.name]: 100_000n } }),
      ],
      { payer: admin.wallet },
    );
    await submit(minted, admin);

    const t = await now();
    const a = await admin.moiety.createMarket({
      question: questionHash("Will the devnet produce a block every second?"),
      collateral: LOVELACE,
      unit: UNIT_A,
      closeTime: t + 120_000,
      resolveDeadline: t + 180_000,
      claimDeadline: t + 3_600_000,
      resolver: { kind: "key", hash: admin.key },
    });
    await submit(a.built, admin);
    marketA = a.marketId;

    const tb = await now();
    const b = await admin.moiety.createMarket({
      question: questionHash("Will nobody resolve this market?"),
      collateral: tusd,
      unit: UNIT_B,
      closeTime: tb + 40_000,
      resolveDeadline: tb + 45_000,
      claimDeadline: tb + 95_000,
      resolver: { kind: "key", hash: admin.key },
    });
    await submit(b.built, admin);
    marketB = b.marketId;

    const markets = await admin.moiety.markets();
    expect(markets.map((m) => m.id).sort()).toEqual([marketA, marketB].sort());
    // The market snapshotted Settings: fee, treasury, bond, liveness, court window.
    expect((await admin.moiety.market(marketA)).datum).toMatchObject({
      feeBps: FEE_BPS,
      treasury,
      bond: 10n * ADA,
      liveness: 2_000,
      courtWindow: 1_000,
      outcome: null,
      unit: UNIT_A,
    });
    const fees = (await provider.fetchAddressUTxOs(treasury))
      .map((u) => ({ tag: tryDecode(decodeTreasuryTag, u.output.plutusData), lovelace: quantityOf(u, "lovelace") }))
      .filter((f) => f.tag?.kind === "CreationFee");
    expect(fees.map((f) => (f.tag as { market: string }).market).sort()).toEqual([marketA, marketB].sort());
    for (const f of fees) expect(f.lovelace).toBeGreaterThanOrEqual(3n * ADA);
  }, STEP);

  it("mints complete sets against collateral locked in vaults", async () => {
    await submit(await alice.moiety.mintSets(marketA, 10n), alice);
    await submit(await alice.moiety.mintSets(marketB, 6n), alice);
    expect(await position(alice, marketA)).toMatchObject({ yes: 10n, no: 10n });
    expect(await position(alice, marketB)).toMatchObject({ yes: 6n, no: 6n });
    expect(await vaultHoldings(marketA)).toBe(10n * UNIT_A);
    expect(await vaultHoldings(marketB)).toBe(6n * UNIT_B);
    expect(await balance(alice.address, tusd.policy + tusd.name)).toBe(100_000n - 6000n);
  }, STEP);

  it("places a YES ask, a YES bid and a NO bid", async () => {
    const expires = (await now()) + 3_600_000;
    const [ask, bid, noBid] = await Promise.all([
      alice.moiety.placeOrder({ market: marketA, side: "Yes", kind: "Ask", price: 1_200_000n, quantity: 4n, expires }),
      bob.moiety.placeOrder({ market: marketA, side: "Yes", kind: "Bid", price: 1_000_000n, quantity: 5n, expires }),
      carol.moiety.placeOrder({ market: marketA, side: "No", kind: "Bid", price: 1_100_000n, quantity: 5n, expires }),
    ]);
    await Promise.all([submit(ask, alice), submit(bid, bob), submit(noBid, carol)]);
    for (const [name, built] of [["ask", ask], ["bid", bid], ["noBid", noBid]] as const) {
      const out = built.outputs.find((o) => o.label === "order")!;
      orders[name] = { txHash: out.txHash, outputIndex: out.outputIndex };
    }
    const book = await bob.moiety.orderBook(marketA);
    expect(book.asks.map((o) => [o.datum.side, o.available])).toEqual([["Yes", 4n]]);
    expect(book.bids.map((o) => [o.datum.side, o.datum.price, o.available])).toEqual([
      ["No", 1_100_000n, 5n],
      ["Yes", 1_000_000n, 5n],
    ]);
  }, STEP);

  it("fills part of the ask and part of the bid at the makers' prices", async () => {
    const yes = shareUnit(deployment, "Yes", marketA);
    const buy = await bob.moiety.fill(orders.ask!, 2n);
    await submit(buy, bob);
    const ask = buy.outputs.find((o) => o.label === "order")!;
    orders.ask = { txHash: ask.txHash, outputIndex: ask.outputIndex };
    const askOrder = await bob.moiety.order(orders.ask);
    expect(askOrder.shares).toBe(2n);
    expect(askOrder.datum.previous).not.toBeNull();
    expect((await position(bob, marketA)).yes).toBe(2n);

    const before = await alice.moiety.order(orders.bid!);
    const sell = await alice.moiety.fill(orders.bid!, 1n);
    await submit(sell, alice);
    const bid = sell.outputs.find((o) => o.label === "order")!;
    orders.bid = { txHash: bid.txHash, outputIndex: bid.outputIndex };
    const after = await alice.moiety.order(orders.bid);
    expect(after.shares).toBe(1n);
    expect(before.collateral - after.collateral).toBe(1_000_000n);
    expect(quantityOf(after.utxo, yes)).toBe(1n);
    expect((await position(alice, marketA)).yes).toBe(5n);
  }, STEP);

  it("refuses a fill that pays less than the ask's price (node)", async () => {
    const order = await bob.moiety.order(orders.ask!);
    const market = await bob.moiety.market(marketA);
    const parts = fillOrderParts({ deployment, market, order, quantity: 1n, validUntil: (await now()) + 60_000 });
    const honest = flattenParts(parts).find((p) => p.label === "order")!;
    const coin = BigInt((honest as { output: { amount: { coin: string } } }).output.amount.coin);
    // Same continuation, one lovelace short of quantity × price.
    const shortChanged = output({
      label: "order",
      address: deployment.scripts.book.address,
      value: { lovelace: coin - 1n, [shareUnit(deployment, "Yes", marketA)]: 1n },
      datum: { type: "inline", data: orderDatumToData({ ...order.datum, previous: order.ref }) },
    });
    await expectNodeRejects(replacing(parts, (p) => p.label === "order", [shortChanged]), bob, /order-in/);
    expect((await bob.moiety.order(orders.ask!)).shares).toBe(2n);
  }, STEP);

  it("mint-matches the YES bid with the NO bid, keeping the surplus for the matcher", async () => {
    const vaultBefore = await vaultHoldings(marketA);
    const built = await dave.moiety.matchBids(orders.bid!, orders.noBid!, 3n);
    await submit(built, dave);
    const yesOut = built.outputs.find((o) => o.label === "yes-bid")!;
    const noOut = built.outputs.find((o) => o.label === "no-bid")!;
    orders.bid = { txHash: yesOut.txHash, outputIndex: yesOut.outputIndex };
    orders.noBid = { txHash: noOut.txHash, outputIndex: noOut.outputIndex };
    expect((await dave.moiety.order(orders.bid)).shares).toBe(4n);
    expect((await dave.moiety.order(orders.noBid)).shares).toBe(3n);
    expect((await vaultHoldings(marketA)) - vaultBefore).toBe(3n * UNIT_A);
    // 3 × (1.0 + 1.1 − 2.0) ADA surplus, less the fee dave paid.
    const daveChange = built.outputs.filter((o) => o.change).reduce((t, o) => t + BigInt(o.value.lovelace), 0n);
    const daveIn = built.inputs.filter((i) => i.address === dave.address).reduce((t, i) => t + BigInt(i.value.lovelace), 0n);
    expect(daveChange - daveIn + built.fee).toBe(300_000n);
  }, STEP);

  it("lets the owner cancel an order and take everything back", async () => {
    await submit(await carol.moiety.cancel(orders.noBid!), carol);
    expect((await position(carol, marketA)).no).toBe(3n);
    expect((await carol.moiety.orderBook(marketA, "No")).bids).toEqual([]);
  }, STEP);

  it("refunds an unresolved market as Invalid after its deadline: exactly half a unit a share", async () => {
    const market = await alice.moiety.market(marketB);
    await waitUntil(provider, market.datum.resolveDeadline + 2000);
    const before = await vaultHoldings(marketB);
    const tusdBefore = await balance(alice.address, tusd.policy + tusd.name);
    const { built, payout, fee, net } = await alice.moiety.redeem(marketB, { yes: 6n, no: 4n });
    expect(payout).toBe(10n * (UNIT_B / 2n));
    expect([fee, net]).toEqual([0n, payout]);
    await submit(built, alice);
    expect(before - (await vaultHoldings(marketB))).toBe(net);
    expect((await balance(alice.address, tusd.policy + tusd.name)) - tusdBefore).toBe(net);
    expect(await position(alice, marketB)).toMatchObject({ yes: 0n, no: 2n });
    // The vault kept its lovelace (a token market's ada never leaves but by a sweep).
    const vaults = await listVaults(provider, deployment, market);
    expect(vaults.reduce((t, v) => t + v.collateral, 0n)).toBe(6n * UNIT_B - net);
  }, STEP);

  it("refuses a sweep before the claim deadline (node)", async () => {
    const market = await admin.moiety.market(marketB);
    const t = await now();
    expect(t).toBeLessThanOrEqual(market.datum.claimDeadline);
    const parts = sweepParts({
      deployment,
      market,
      vaults: await listVaults(provider, deployment, market),
      now: market.datum.claimDeadline + 1,
    });
    const early = replacing(parts, (p) => p.kind === "validity", [validity({ from: t, until: t + 60_000 })]);
    await expectNodeRejects(early, admin, /vault-in/);
    expect(await vaultHoldings(marketB)).toBe(1000n);
  }, STEP);

  it("refuses minting sets after the market closed (node)", async () => {
    const market = await alice.moiety.market(marketA);
    await waitUntil(provider, market.datum.closeTime + 1000);
    const t = await now();
    const parts = mintSetsParts({ deployment, market, settings: await alice.moiety.settings(), sets: 1n, validUntil: t + 60_000 });
    const late = replacing(parts, (p) => p.kind === "validity", [validity({ from: t, until: t + 60_000 })]);
    await expectNodeRejects(late, alice, /shares/);
  }, STEP + 120_000);

  it("refuses a resolution not authorized by the resolver (node)", async () => {
    const market = await bob.moiety.market(marketA);
    const t = await now();
    const parts = resolveMarketParts({ deployment, market, outcome: "NoWins", validFrom: t, validUntil: t + 60_000 });
    const forged = replacing(parts, (p) => p.kind === "guard", [guard.pubKey({ keyHash: bob.key })]);
    await expectNodeRejects(forged, bob, /market-in/);
    expect((await bob.moiety.market(marketA)).datum.outcome).toBeNull();
  }, STEP);

  it("resolves YesWins with the resolver key", async () => {
    await submit(await admin.moiety.resolve(marketA, "YesWins"), admin);
    expect((await admin.moiety.market(marketA)).datum.outcome).toBe("YesWins");
  }, STEP);

  it("refuses a fill once the market is resolved (node)", async () => {
    const market = await bob.moiety.market(marketA);
    const order = await bob.moiety.order(orders.ask!);
    // Pretend the market is still open, so the parts build; the chain reads the real one.
    const stale = { ...market, datum: { ...market.datum, outcome: null } };
    const parts = fillOrderParts({ deployment, market: stale, order, quantity: 1n, validUntil: (await now()) + 30_000 });
    await expectNodeRejects(parts, bob, /order-in/);
    expect((await bob.moiety.order(orders.ask!)).shares).toBe(2n);
  }, STEP);

  it("refuses a redemption above the payout net of the fee (node)", async () => {
    const market = await alice.moiety.market(marketA);
    const vaults = await listVaults(provider, deployment, market);
    const parts = redeemParts({ deployment, market, vaults, yes: 5n, no: 0n, now: await now() });
    const kept = flattenParts(parts).find((p) => p.label === "vault")!;
    const coin = BigInt((kept as { output: { amount: { coin: string } } }).output.amount.coin);
    const greedy = replacing(parts, (p) => p.label === "vault", [vaultOutput(deployment, market, coin - 1n, 4310)]);
    await expectNodeRejects(greedy, alice, /shares/);
  }, STEP);

  it("redeems winning shares net of the fee, the fee staying in the vaults", async () => {
    const before = await vaultHoldings(marketA);
    const { built, payout, fee, net } = await alice.moiety.redeem(marketA, { yes: 5n, no: 0n });
    expect([payout, fee, net]).toEqual([10n * ADA, 200_000n, 9_800_000n]);
    await submit(built, alice);
    expect(before - (await vaultHoldings(marketA))).toBe(net);
    expect((await position(alice, marketA)).yes).toBe(0n);

    // bob takes his bid back (1 + 3 YES and his unspent lovelace) and redeems 6 YES.
    await submit(await bob.moiety.cancel(orders.bid!), bob);
    expect((await position(bob, marketA)).yes).toBe(6n);
    const second = await bob.moiety.redeem(marketA);
    expect(second.net).toBe(6n * UNIT_A - 240_000n);
    await submit(second.built, bob);
    // What is left: the payout of alice's 2 unsold YES on the book, and both fees.
    expect(await vaultHoldings(marketA)).toBe(2n * UNIT_A + 200_000n + 240_000n);
  }, STEP);

  it("burns losing shares for nothing, leaving the vaults untouched", async () => {
    const before = await vaultHoldings(marketA);
    const { built, payout } = await alice.moiety.redeem(marketA, { yes: 0n, no: 10n });
    expect(payout).toBe(0n);
    await submit(built, alice);
    expect(await position(alice, marketA)).toMatchObject({ yes: 0n, no: 0n });
    expect(await vaultHoldings(marketA)).toBe(before);
  }, STEP);

  it("lets anyone sweep the expired market's vaults to its treasury after the claim deadline", async () => {
    const market = await dave.moiety.market(marketB);
    expect(market.datum.treasury).toBe(treasury);
    await waitUntil(provider, market.datum.claimDeadline + 2000);
    const unit = tusd.policy + tusd.name;
    const before = await balance(treasury, unit);
    const built = await dave.moiety.sweep(marketB);
    expect(built.referenceInputs.map((u) => u.address)).not.toContain(deployment.settings.address);
    await submit(built, dave);
    expect(await vaultHoldings(marketB)).toBe(0n);
    // alice's 2 unredeemed NO (half a unit each) went with it.
    expect((await balance(treasury, unit)) - before).toBe(1000n);
    const receipt = built.outputs.find((o) => o.label === "sweep")!;
    expect(receipt.address).toBe(treasury);
    expect(decodeTreasuryTag(receipt.datum!.type === "inline" ? receipt.datum!.data.content : "")).toEqual({
      kind: "SweepOf",
      market: marketB,
    });
  }, STEP + 120_000);
});
