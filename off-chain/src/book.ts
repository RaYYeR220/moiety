import {
  type IFetcher,
  type OutputPart,
  type PartEntry,
  referenceInput,
  spend,
  type SpendPart,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { authorizationParts, type ScriptAuthorizer } from "@contracts-library/meshjs";

import {
  addTo,
  DEFAULT_COINS_PER_UTXO_SIZE,
  isLovelace,
  lovelaceOf,
  minLovelace,
  outputAtLeast,
  quantityOf,
  refOf,
  unitOf,
  valueOf,
} from "./chain.js";
import {
  type Credential,
  decodeOrderDatum,
  type OrderDatum,
  orderDatumToData,
  type OrderKind,
  orderSpendRedeemer,
  type OutRef,
  type Side,
  tryDecode,
} from "./codec.js";
import { type Deployment, scriptInput, shareUnit } from "./deployment.js";
import type { MarketRef } from "./market.js";
import type { SettingsSnapshot } from "./settings.js";
import { sharesMint, vaultOutput } from "./shares.js";

// The batcherless order book: resting limit orders for shares, each a UTxO at
// the book address holding what its maker offers (collateral for a bid, shares
// for an ask) and accumulating what the maker receives. Anyone fills any part
// of an order at its price; the owner cancels to take everything back. A YES
// bid and a NO bid whose prices add up to at least one unit are matched by
// minting complete sets into both. Browser-safe.

/** A resting order as read from chain. */
export type OrderRef = {
  utxo: UTxO;
  ref: OutRef;
  datum: OrderDatum;
  /** Shares of the order's side it holds. */
  shares: bigint;
  /** Collateral it holds (for a lovelace market, all its lovelace). */
  collateral: bigint;
  /** Shares a taker can trade against it now: held (ask) or affordable (bid). */
  available: bigint;
};

/** The side's share unit of an order. */
const orderShareUnit = (deployment: Deployment, datum: OrderDatum) =>
  shareUnit(deployment, datum.side, datum.market);

const orderParams = (deployment: Deployment, datum: OrderDatum, value: Record<string, bigint>, label = "order") => ({
  label,
  address: deployment.scripts.book.address,
  value,
  datum: { type: "inline" as const, data: orderDatumToData(datum) },
});

/**
 * The datum an order carries once filled: `previous` set, which makes it
 * larger (and its minimum UTxO higher) than when first placed.
 */
const filledDatum = (datum: OrderDatum): OrderDatum => ({
  ...datum,
  previous: { txHash: "00".repeat(32), outputIndex: 65_535 },
});

/** The least lovelace an order holding `value` needs, after any fill. */
const orderMin = (deployment: Deployment, datum: OrderDatum, value: Record<string, bigint>, cpus: number) =>
  minLovelace(orderParams(deployment, filledDatum(datum), value), cpus);

/**
 * The lovelace an order output keeps aside for its minimum UTxO in a lovelace
 * market (where lovelace is also the collateral), sized for holding `shares`.
 */
function reserveFor(deployment: Deployment, datum: OrderDatum, shares: bigint, cpus: number): bigint {
  const value = shares > 0n ? { [orderShareUnit(deployment, datum)]: shares } : {};
  return orderMin(deployment, datum, value, cpus);
}

export function toOrderRef(deployment: Deployment, utxo: UTxO, cpus = DEFAULT_COINS_PER_UTXO_SIZE): OrderRef | null {
  const datum = tryDecode(decodeOrderDatum, utxo.output.plutusData);
  if (datum === null || datum.price <= 0n) return null;
  const shares = quantityOf(utxo, orderShareUnit(deployment, datum));
  const collateral = quantityOf(utxo, unitOf(datum.collateral));
  let available: bigint;
  if (datum.kind === "Ask") {
    available = shares;
  } else {
    const reserve = isLovelace(datum.collateral) ? reserveFor(deployment, datum, shares + 1n, cpus) : 0n;
    const spendable = collateral - reserve;
    available = spendable > 0n ? spendable / datum.price : 0n;
  }
  return { utxo, ref: refOf(utxo), datum, shares, collateral, available };
}

/** One market's book: bids best (highest) first, asks best (lowest) first. */
export type OrderBook = { bids: OrderRef[]; asks: OrderRef[] };

/** Every resting order at the book address. */
export async function listOrders(fetcher: IFetcher, deployment: Deployment): Promise<OrderRef[]> {
  const utxos = await fetcher.fetchAddressUTxOs(deployment.scripts.book.address);
  return utxos.map((u) => toOrderRef(deployment, u)).filter((o): o is OrderRef => o !== null);
}

/** The book of one market, optionally one side only. */
export async function orderBook(
  fetcher: IFetcher,
  deployment: Deployment,
  market: string,
  side?: Side,
): Promise<OrderBook> {
  const orders = (await listOrders(fetcher, deployment)).filter(
    (o) => o.datum.market === market && (side === undefined || o.datum.side === side),
  );
  const byPrice = (dir: 1 | -1) => (a: OrderRef, b: OrderRef) =>
    a.datum.price === b.datum.price ? 0 : (a.datum.price > b.datum.price ? dir : -dir);
  return {
    bids: orders.filter((o) => o.datum.kind === "Bid").sort(byPrice(-1)),
    asks: orders.filter((o) => o.datum.kind === "Ask").sort(byPrice(1)),
  };
}

/** A YES bid and a NO bid that pay at least one unit together: a mint-match. */
export type Crossing = {
  market: string;
  yes: OrderRef;
  no: OrderRef;
  /** Complete sets the two bids can take: the smaller of what each can pay for. */
  quantity: bigint;
  /** What the matcher keeps: (yes price + no price − unit) × quantity. */
  surplus: bigint;
};

/**
 * The mint-match each open market offers at `now`: its best YES bid against
 * its best NO bid, when their prices add up to one unit or more. One per
 * market, since a match changes both bids; run again after it lands.
 * Expired bids, empty bids and bids priced in another asset are skipped.
 */
export function crossings(markets: readonly MarketRef[], orders: readonly OrderRef[], now: number): Crossing[] {
  const found: Crossing[] = [];
  for (const market of markets) {
    const d = market.datum;
    if (d.outcome !== null || now >= d.closeTime) continue;
    const bids = orders.filter(
      (o) =>
        o.datum.market === market.id &&
        o.datum.kind === "Bid" &&
        o.datum.expires > now &&
        o.available > 0n &&
        unitOf(o.datum.collateral) === unitOf(d.collateral),
    );
    const best = (side: Side) =>
      bids.filter((o) => o.datum.side === side).reduce<OrderRef | null>((top, o) => (top === null || o.datum.price > top.datum.price ? o : top), null);
    const yes = best("Yes");
    const no = best("No");
    if (yes === null || no === null || yes.datum.price + no.datum.price < d.unit) continue;
    const quantity = yes.available < no.available ? yes.available : no.available;
    found.push({ market: market.id, yes, no, quantity, surplus: (yes.datum.price + no.datum.price - d.unit) * quantity });
  }
  return found;
}

/** One order by out ref, or null. */
export async function getOrder(fetcher: IFetcher, deployment: Deployment, ref: OutRef): Promise<OrderRef | null> {
  const utxos = await fetcher.fetchUTxOs(ref.txHash, ref.outputIndex);
  const utxo = utxos.find(
    (u) => u.input.outputIndex === ref.outputIndex && u.output.address === deployment.scripts.book.address,
  );
  return utxo === undefined ? null : toOrderRef(deployment, utxo);
}

/**
 * Place a limit order: a bid locks `quantity × price` collateral (plus, in a
 * lovelace market, the minimum UTxO it keeps after a full fill), an ask locks
 * `quantity` shares.
 */
export function placeOrderParts(p: {
  deployment: Deployment;
  market: Pick<MarketRef, "id" | "datum">;
  owner: Credential;
  side: Side;
  kind: OrderKind;
  /** Collateral base units per share. */
  price: bigint;
  quantity: bigint;
  /**
   * POSIX ms after which the order can no longer be filled. Default: the
   * market's close, so a resting order is never filled between the outcome
   * becoming known and being recorded.
   */
  expires?: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  if (p.price <= 0n) throw new Error("Price must be positive");
  if (p.quantity <= 0n) throw new Error("Quantity must be positive");
  if (market.datum.outcome !== null) throw new Error("The market is resolved");
  const datum: OrderDatum = {
    owner: p.owner,
    market: market.id,
    side: p.side,
    kind: p.kind,
    collateral: market.datum.collateral,
    price: p.price,
    expires: p.expires ?? market.datum.closeTime,
    previous: null,
  };
  const share = orderShareUnit(deployment, datum);
  const collateralUnit = unitOf(datum.collateral);
  const ada = isLovelace(datum.collateral);
  if (p.kind === "Ask") {
    // Sized for the proceeds of a full fill too, so fills never need to add lovelace.
    const sized = ada ? { [share]: p.quantity } : { [share]: p.quantity, [collateralUnit]: p.price * p.quantity };
    const min = orderMin(deployment, datum, sized, cpus);
    return [outputAtLeast(orderParams(deployment, datum, { [share]: p.quantity }), min, cpus)];
  }
  const offer = p.price * p.quantity;
  if (ada) {
    const reserve = reserveFor(deployment, datum, p.quantity, cpus);
    return [outputAtLeast(orderParams(deployment, datum, {}), offer + reserve, cpus)];
  }
  const sized = { [collateralUnit]: offer, [share]: p.quantity };
  const min = orderMin(deployment, datum, sized, cpus);
  return [outputAtLeast(orderParams(deployment, datum, { [collateralUnit]: offer }), min, cpus)];
}

/**
 * One fill: spend the order with `Fill` and recreate it (same address and
 * terms, `previous` = its own out ref) after trading `quantity` shares at its
 * price. A bid gains the shares and pays their price; an ask gives the shares
 * and is paid.
 */
export function fillLeg(p: {
  deployment: Deployment;
  order: UTxO | OrderRef;
  quantity: bigint;
  label?: string;
  coinsPerUtxoSize?: number;
}): { spend: SpendPart; output: OutputPart; datum: OrderDatum } {
  const { deployment } = p;
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  const order = "datum" in p.order ? p.order : toOrderRef(deployment, p.order, cpus);
  if (order === null) throw new Error("Not an order UTxO");
  if (p.quantity <= 0n) throw new Error("Fill at least one share");
  const { datum, utxo } = order;
  const label = p.label ?? "order";
  const share = orderShareUnit(deployment, datum);
  const collateralUnit = unitOf(datum.collateral);
  const ada = isLovelace(datum.collateral);
  const amount = p.quantity * datum.price;

  let value: Record<string, bigint> = valueOf(utxo);
  if (datum.kind === "Bid") {
    if (order.collateral < amount) throw new Error(`The bid holds ${order.collateral}; ${amount} needed`);
    value = addTo(addTo(value, share, p.quantity), collateralUnit, -amount);
  } else {
    if (order.shares < p.quantity) throw new Error(`The ask holds ${order.shares} shares; ${p.quantity} asked`);
    value = addTo(addTo(value, share, -p.quantity), collateralUnit, amount);
  }
  const next: OrderDatum = { ...datum, previous: order.ref };
  const { lovelace, ...tokens } = value;
  let continuation: OutputPart;
  if (ada) {
    const min = minLovelace(orderParams(deployment, next, tokens, label), cpus);
    if (lovelace! < min) {
      throw new Error(`The bid cannot pay for ${p.quantity} shares and keep its minimum UTxO`);
    }
    continuation = outputAtLeast(orderParams(deployment, next, tokens, label), lovelace!, cpus);
  } else {
    // Lovelace may only grow: top it up if the new assets need more.
    continuation = outputAtLeast(orderParams(deployment, next, tokens, label), lovelaceOf(utxo), cpus);
  }
  return {
    spend: spend.plutus({
      label: `${label}-in`,
      utxo,
      script: scriptInput(deployment, "book"),
      redeemer: { data: orderSpendRedeemer("Fill") },
    }),
    output: continuation,
    datum,
  };
}

/**
 * Fill `quantity` shares of an order (partial fills welcome) while its market
 * is unresolved: before the order expires and before the market's resolve
 * deadline, with the market read as a reference input.
 */
export function fillOrderParts(p: {
  deployment: Deployment;
  market: MarketRef;
  order: UTxO | OrderRef;
  quantity: bigint;
  validUntil: number;
  validFrom?: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const leg = fillLeg(p);
  if (leg.datum.market !== p.market.id) throw new Error("The order is not on this market");
  const [mine, theirs] = [leg.datum.collateral, p.market.datum.collateral];
  if (mine.policy !== theirs.policy || mine.name !== theirs.name) {
    throw new Error("The order is not priced in the market's collateral");
  }
  if (p.market.datum.outcome !== null) throw new Error("The market is resolved: its book is closed");
  const until = Math.min(p.validUntil, leg.datum.expires, p.market.datum.resolveDeadline);
  if (p.validFrom !== undefined && until <= p.validFrom) {
    throw new Error("The order has expired or the market is past its resolve deadline");
  }
  return [
    leg.spend,
    leg.output,
    referenceInput({ utxo: p.market.utxo, label: "market" }),
    validity(p.validFrom === undefined ? { until } : { from: p.validFrom, until }),
  ];
}

/** Cancel an order: its owner takes everything it holds back (to the payer's change). */
export function cancelOrderParts(p: {
  deployment: Deployment;
  order: UTxO | OrderRef;
  authorizer?: ScriptAuthorizer;
}): PartEntry[] {
  const order = "datum" in p.order ? p.order : toOrderRef(p.deployment, p.order);
  if (order === null) throw new Error("Not an order UTxO");
  return [
    authorizationParts(order.datum.owner, p.authorizer),
    spend.plutus({
      label: "order-in",
      utxo: order.utxo,
      script: scriptInput(p.deployment, "book"),
      redeemer: { data: orderSpendRedeemer("Cancel") },
    }),
  ];
}

/**
 * Match a YES bid with a NO bid whose prices add up to at least one unit: mint
 * `quantity` complete sets, fill the YES bid with the YES shares and the NO bid
 * with the NO shares, lock `quantity × unit` in a new vault, and keep the
 * surplus `quantity × (yes price + no price − unit)` (it goes to the payer).
 */
export function matchBidsParts(p: {
  deployment: Deployment;
  market: MarketRef;
  settings: SettingsSnapshot;
  yesBid: UTxO | OrderRef;
  noBid: UTxO | OrderRef;
  quantity: bigint;
  validUntil: number;
  validFrom?: number;
  coinsPerUtxoSize?: number;
}): PartEntry[] {
  const { deployment, market } = p;
  const cpus = p.coinsPerUtxoSize ?? DEFAULT_COINS_PER_UTXO_SIZE;
  if (p.settings.params.paused) throw new Error("The protocol is paused: no new shares");
  if (market.datum.outcome !== null) throw new Error("The market is resolved");
  const yes = fillLeg({ deployment, order: p.yesBid, quantity: p.quantity, label: "yes-bid", coinsPerUtxoSize: cpus });
  const no = fillLeg({ deployment, order: p.noBid, quantity: p.quantity, label: "no-bid", coinsPerUtxoSize: cpus });
  for (const [leg, side] of [[yes, "Yes"], [no, "No"]] as const) {
    if (leg.datum.kind !== "Bid" || leg.datum.side !== side) throw new Error(`Expected a ${side} bid`);
    if (leg.datum.market !== market.id) throw new Error("Both bids must be on this market");
    if (unitOf(leg.datum.collateral) !== unitOf(market.datum.collateral)) {
      throw new Error("The bids must be priced in the market's collateral");
    }
  }
  if (yes.datum.price + no.datum.price < market.datum.unit) {
    throw new Error("The bids' prices add up to less than one unit");
  }
  const until = Math.min(
    p.validUntil,
    market.datum.closeTime,
    market.datum.resolveDeadline,
    yes.datum.expires,
    no.datum.expires,
  );
  if (p.validFrom !== undefined && until <= p.validFrom) throw new Error("The market is closed or a bid expired");
  return [
    yes.spend,
    yes.output,
    no.spend,
    no.output,
    sharesMint(deployment, market.id, p.quantity, p.quantity),
    vaultOutput(deployment, market, p.quantity * market.datum.unit, cpus),
    referenceInput({ utxo: market.utxo, label: "market" }),
    referenceInput({ utxo: p.settings.utxo, label: "settings" }),
    validity(p.validFrom === undefined ? { until } : { from: p.validFrom, until }),
  ];
}

/** The surplus a match leaves the matcher. */
export const matchSurplus = (yesPrice: bigint, noPrice: bigint, unit: bigint, quantity: bigint): bigint =>
  quantity * (yesPrice + noPrice - unit);
