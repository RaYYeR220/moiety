// A market's book from the resting orders, as plain data (no chain access).

import type { OrderRef } from "moiety-off-chain";

export type Book = {
  yesBids: OrderRef[];
  yesAsks: OrderRef[];
  noBids: OrderRef[];
  noAsks: OrderRef[];
};

const byPrice = (dir: 1 | -1) => (a: OrderRef, b: OrderRef) =>
  a.datum.price === b.datum.price ? 0 : a.datum.price > b.datum.price ? dir : -dir;

/** One market's live book: bids best (highest) first, asks best (lowest) first. */
export function bookOf(orders: readonly OrderRef[], market: string, now?: number): Book {
  const live = orders.filter((o) => o.datum.market === market && (now === undefined || o.datum.expires > now));
  const pick = (side: "Yes" | "No", kind: "Bid" | "Ask") =>
    live.filter((o) => o.datum.side === side && o.datum.kind === kind).sort(byPrice(kind === "Bid" ? -1 : 1));
  return { yesBids: pick("Yes", "Bid"), yesAsks: pick("Yes", "Ask"), noBids: pick("No", "Bid"), noAsks: pick("No", "Ask") };
}

/** Best order on each side of a book that can trade now, or null. */
export function bests(book: Book) {
  const first = (list: OrderRef[]) => list.find((o) => o.available > 0n) ?? null;
  return {
    yesBid: first(book.yesBids),
    yesAsk: first(book.yesAsks),
    noBid: first(book.noBids),
    noAsk: first(book.noAsks),
  };
}

/** Whether an order belongs to a payment key. */
export const ownedBy = (order: OrderRef, keyHash: string | null | undefined): boolean =>
  !!keyHash && order.datum.owner.kind === "key" && order.datum.owner.hash === keyHash;
