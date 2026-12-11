// One read of the protocol state: every market, every resting order, every
// vault and every live assertion, in five provider calls, decoded with the
// SDK's own decoders.

import {
  type AssertionRef,
  chainTime,
  decodeVaultDatum,
  type Deployment,
  listAssertions,
  listMarkets,
  lovelaceOf,
  marketPhase,
  type MarketPhase,
  type MarketRef,
  type OrderRef,
  quantityOf,
  settlementOutcome,
  toOrderRef,
  tryDecode,
  unitOf,
} from "moiety-off-chain";
import type { IFetcher } from "@meshsdk/core";

import type { Outcome } from "../math";
import { type Book, bookOf } from "./book";

export { type Book, bests, bookOf } from "./book";

export type VaultTotals = { collateral: bigint; lovelace: bigint; count: number };

export type MarketView = {
  id: string;
  ref: MarketRef;
  phase: MarketPhase;
  /** Recorded outcome, or Invalid once past the resolve deadline unresolved. */
  settlement: Outcome | null;
  book: Book;
  vault: VaultTotals;
  assertions: AssertionRef[];
  /** Whether the market is resolved by the deployment's optimistic resolver. */
  optimistic: boolean;
};

export type ProtocolState = {
  now: number;
  markets: MarketView[];
  orders: OrderRef[];
};

export const isOptimistic = (deployment: Deployment, market: MarketRef): boolean =>
  deployment.resolver !== undefined &&
  market.datum.resolver.kind === "script" &&
  market.datum.resolver.hash === deployment.resolver.hash;

export async function readProtocol(fetcher: IFetcher, deployment: Deployment): Promise<ProtocolState> {
  const [now, markets, bookUtxos, vaultUtxos, assertions] = await Promise.all([
    chainTime(fetcher),
    listMarkets(fetcher, deployment),
    fetcher.fetchAddressUTxOs(deployment.scripts.book.address),
    fetcher.fetchAddressUTxOs(deployment.scripts.shares.address),
    deployment.resolver ? listAssertions(fetcher, deployment).catch(() => [] as AssertionRef[]) : Promise.resolve([] as AssertionRef[]),
  ]);
  const orders = bookUtxos.map((u) => toOrderRef(deployment, u)).filter((o): o is OrderRef => o !== null);

  const vaults = new Map<string, VaultTotals>();
  const units = new Map(markets.map((m) => [m.id, unitOf(m.datum.collateral)]));
  for (const utxo of vaultUtxos) {
    const datum = tryDecode(decodeVaultDatum, utxo.output.plutusData);
    if (datum === null || !units.has(datum.market)) continue;
    const total = vaults.get(datum.market) ?? { collateral: 0n, lovelace: 0n, count: 0 };
    total.collateral += quantityOf(utxo, units.get(datum.market)!);
    total.lovelace += lovelaceOf(utxo);
    total.count += 1;
    vaults.set(datum.market, total);
  }

  return {
    now,
    orders,
    markets: markets.map((ref) => ({
      id: ref.id,
      ref,
      phase: marketPhase(ref.datum, now),
      settlement: settlementOutcome(ref.datum, now),
      book: bookOf(orders, ref.id, now),
      vault: vaults.get(ref.id) ?? { collateral: 0n, lovelace: 0n, count: 0 },
      assertions: assertions.filter((a) => a.datum.market === ref.id),
      optimistic: isOptimistic(deployment, ref),
    })),
  };
}
