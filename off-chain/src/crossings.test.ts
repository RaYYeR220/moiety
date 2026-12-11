import { describe, expect, it } from "vitest";

import { crossings, type OrderRef } from "./book.js";
import { LOVELACE, type OrderKind, type Side } from "./codec.js";
import type { MarketRef } from "./market.js";

const NOW = 1_800_000_000_000;
const UNIT = 2_000_000n;
const USDM = { policy: "c48cbb3d5e57ed56e276bc45f99ab39abe94e6cd7ac39fb402da47ad", name: "0014df105553444d" };

const market = (id: string, over: Partial<MarketRef["datum"]> = {}): MarketRef =>
  ({ id, utxo: {}, datum: { collateral: LOVELACE, unit: UNIT, closeTime: NOW + 3_600_000, outcome: null, ...over } }) as unknown as MarketRef;

let n = 0;
const bid = (marketId: string, side: Side, price: bigint, available: bigint, over: Record<string, unknown> = {}): OrderRef =>
  ({
    ref: { txHash: (++n).toString(16).padStart(64, "0"), outputIndex: 0 },
    available,
    datum: { market: marketId, side, kind: "Bid" as OrderKind, collateral: LOVELACE, price, expires: NOW + 3_600_000, ...over },
  }) as unknown as OrderRef;

describe("crossings: the mint-matches a keeper can submit", () => {
  it("pairs the best YES bid with the best NO bid when they pay a unit or more", () => {
    const m = market("aa");
    const orders = [
      bid("aa", "Yes", 500_000n, 10n),
      bid("aa", "Yes", 600_000n, 3n),
      bid("aa", "No", 1_420_000n, 12n),
      bid("aa", "No", 1_000_000n, 50n),
    ];
    const [c, ...rest] = crossings([m], orders, NOW);
    expect(rest).toEqual([]);
    expect(c.yes.datum.price).toBe(600_000n);
    expect(c.no.datum.price).toBe(1_420_000n);
    expect(c.quantity).toBe(3n);
    expect(c.surplus).toBe(60_000n);
  });

  it("finds nothing when the best bids add up to less than a unit", () => {
    const orders = [bid("aa", "Yes", 420_000n, 12n), bid("aa", "No", 1_420_000n, 12n)];
    expect(crossings([market("aa")], orders, NOW)).toEqual([]);
  });

  it("an exact unit crosses with no surplus", () => {
    const [c] = crossings([market("aa")], [bid("aa", "Yes", 580_000n, 4n), bid("aa", "No", 1_420_000n, 9n)], NOW);
    expect(c.quantity).toBe(4n);
    expect(c.surplus).toBe(0n);
  });

  it("skips expired, empty and foreign-asset bids, and other markets' bids", () => {
    const orders = [
      bid("aa", "Yes", 1_900_000n, 5n, { expires: NOW }),
      bid("aa", "Yes", 1_800_000n, 0n),
      bid("aa", "Yes", 1_700_000n, 5n, { collateral: USDM }),
      bid("bb", "Yes", 1_600_000n, 5n),
      bid("aa", "No", 1_000_000n, 5n),
    ];
    expect(crossings([market("aa")], orders, NOW)).toEqual([]);
  });

  it("skips markets that are closed or resolved", () => {
    const orders = [bid("aa", "Yes", 1_000_000n, 5n), bid("aa", "No", 1_000_000n, 5n), bid("bb", "Yes", 1_000_000n, 5n), bid("bb", "No", 1_000_000n, 5n)];
    const closed = market("aa", { closeTime: NOW });
    const resolved = market("bb", { outcome: "YesWins" });
    expect(crossings([closed, resolved], orders, NOW)).toEqual([]);
    expect(crossings([market("aa"), market("bb")], orders, NOW).map((c) => c.market)).toEqual(["aa", "bb"]);
  });
});
