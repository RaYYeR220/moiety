import {
  type BuiltTx,
  guard,
  mint,
  type NativeScript,
  type NetworkInput,
  output,
  resolveNativeScriptHash,
  TxBuilder,
  validity,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { fillOrderParts } from "./book.js";
import { flattenParts, quantityOf, utf8Hex } from "./chain.js";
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
import { type Actor as DevnetActor, canRun, Devnet, mustFail, replacing } from "./devnet.helpers.js";
import { waitUntil } from "./node.js";
import { listVaults, mintSetsParts, redeemParts, sweepParts, vaultOutput } from "./shares.js";

// The whole Moiety lifecycle on a real local devnet (Yaci DevKit): launch
// Settings, publish reference scripts, create a lovelace market and a token
// market, mint, trade on the book (partial fills of an ask and a bid, a
// mint-match of opposite bids, a cancel), resolve YesWins, redeem winners net
// of the fee, burn losers for nothing, refund the unresolved market as
// Invalid, sweep it after its claim deadline. Six transactions that break a
// validator rule are built without local evaluation and must be refused by
// the node.
//
// Runs only when a devnet is up (INDEXER_URL, set by the devnet component's
// `just test`) and the blueprint is bundled; skips otherwise.

if (mustFail) {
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

type Actor = DevnetActor & { moiety: Moiety };

(canRun ? describe : describe.skip)("Moiety on a Yaci devnet", () => {
  const devnet = new Devnet();
  const { provider } = devnet;
  let network: NetworkInput;
  let deployment: Deployment;
  let admin: Actor, alice: Actor, bob: Actor, carol: Actor, dave: Actor;
  let treasury: string;
  let tusd: AssetClass;
  let marketA: string; // lovelace collateral, resolved YesWins
  let marketB: string; // token collateral, left unresolved
  const orders: Record<string, { txHash: string; outputIndex: number }> = {};

  const now = () => devnet.now();
  const withClient = (a: Actor) => {
    a.moiety = new Moiety({ provider, network, wallet: a.wallet, deployment });
  };
  const submit = (built: BuiltTx, payer: Actor, ...others: Actor[]) => devnet.submit(built, payer, ...others);
  const expectNodeRejects = devnet.expectNodeRejects.bind(devnet);

  const position = async (a: Actor, market: string) =>
    (await a.moiety.positions()).find((p) => p.market === market) ?? { market, yes: 0n, no: 0n };

  const vaultHoldings = async (market: string) => (await admin.moiety.vaultTotal(market)).collateral;

  const balance = async (address: string, unit: string) =>
    (await provider.fetchAddressUTxOs(address)).reduce((t, u) => t + quantityOf(u, unit), 0n);

  beforeAll(async () => {
    await devnet.init();
    network = devnet.network;
    const make = async (name: string) => ({ ...(await devnet.actor(name)), moiety: undefined as never }) as Actor;
    [admin, alice, bob, carol, dave] = await Promise.all(["admin", "alice", "bob", "carol", "dave"].map(make));
    treasury = (await make("treasury")).address;
    await devnet.fund([admin, alice, bob, carol, dave], (a) => (a === admin ? "5000" : "2000"));
  }, 300_000);

  it("launches Settings and publishes the validators as reference scripts", async () => {
    const params: ProtocolParams = {
      paused: false,
      feeBps: FEE_BPS,
      creationFee: 3n * ADA,
      treasury,
      bond: 10n * ADA,
      // Short windows so the markets below fit in a few minutes: each market's
      // resolution window must exceed liveness + court window (11 s; liveness
      // has a 10 s floor) and its claim window last at least 30 s.
      liveness: 10_000,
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
      resolveDeadline: tb + 55_000,
      claimDeadline: tb + 105_000,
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
      liveness: 10_000,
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
