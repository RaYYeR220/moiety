import { describe, expect, it } from "vitest";

import { matchSurplus } from "./book.js";
import { blake2b256, parseRef, refString, utf8Hex } from "./chain.js";
import { parseShareName, shareName } from "./deployment.js";
import { marketIdFromSeed, marketPhase, questionHash, settlementOutcome } from "./market.js";
import { feeFor, payoutFor, redemptionFor } from "./shares.js";

// Pure arithmetic and identifiers: payouts, fees, matching surplus, market
// ids, share names, phases.

describe("payouts and fees", () => {
  const unit = 2_000_000n;

  it("pays one unit per winning share and nothing per losing share", () => {
    expect(payoutFor("YesWins", unit, 5n, 0n)).toBe(10_000_000n);
    expect(payoutFor("YesWins", unit, 0n, 7n)).toBe(0n);
    expect(payoutFor("NoWins", unit, 3n, 4n)).toBe(8_000_000n);
  });

  it("pays half a unit per share of either side when Invalid", () => {
    expect(payoutFor("Invalid", unit, 1n, 0n)).toBe(1_000_000n);
    expect(payoutFor("Invalid", unit, 6n, 4n)).toBe(10_000_000n);
    // a complete set is still worth exactly one unit
    expect(payoutFor("Invalid", unit, 1n, 1n)).toBe(unit);
  });

  it("takes floor(payout × fee_bps / 10000) as the fee", () => {
    expect(feeFor(10_000_000n, 200)).toBe(200_000n);
    expect(feeFor(999n, 200)).toBe(19n); // 19.98 rounds down, in the redeemer's favour
    expect(feeFor(123_456_789n, 0)).toBe(0n);
    expect(feeFor(10_000n, 1000)).toBe(1_000n);
  });

  it("gives the net a redemption may take out of the vaults", () => {
    expect(redemptionFor({ unit, feeBps: 200 }, "YesWins", 5n, 10n)).toEqual({
      payout: 10_000_000n,
      fee: 200_000n,
      net: 9_800_000n,
    });
    expect(redemptionFor({ unit, feeBps: 200 }, "NoWins", 5n, 0n).net).toBe(0n);
  });

  it("refunds Invalid shares at exactly half a unit, with no fee", () => {
    expect(redemptionFor({ unit: 1000n, feeBps: 200 }, "Invalid", 6n, 4n)).toEqual({
      payout: 5000n,
      fee: 0n,
      net: 5000n,
    });
    expect(redemptionFor({ unit, feeBps: 1000 }, "Invalid", 1n, 1n).net).toBe(unit);
  });

  it("refuses negative quantities", () => {
    expect(() => payoutFor("YesWins", unit, -1n, 0n)).toThrow();
  });

  it("leaves the matcher yes + no - unit per matched set", () => {
    expect(matchSurplus(1_000_000n, 1_100_000n, unit, 3n)).toBe(300_000n);
    expect(matchSurplus(1_000_000n, 1_000_000n, unit, 3n)).toBe(0n);
  });
});

describe("identifiers", () => {
  // Vectors checked against Aiken's `blake2b_224(cbor.serialise(seed))`.
  it("derives market ids exactly as the market validator does", () => {
    expect(marketIdFromSeed({ txHash: "ef".repeat(32), outputIndex: 7 })).toBe(
      "dd77b11fcbd5ec082e3c879a3bfa676bd376958705aeead889f4681a",
    );
    expect(marketIdFromSeed({ txHash: "00".repeat(32), outputIndex: 300 })).toBe(
      "1c2e9f8231fb78c3948099f9ebfa466c1f4ca724be2d0a4ba3272898",
    );
  });

  it("hashes question documents to 32 bytes", () => {
    const hash = questionHash("Will it rain in Lisbon tomorrow?");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(blake2b256(utf8Hex("Will it rain in Lisbon tomorrow?")));
    expect(questionHash("a")).not.toBe(questionHash("b"));
  });

  it("names shares 0x01/0x02 followed by the market id", () => {
    const market = "11".repeat(28);
    expect(shareName("Yes", market)).toBe(`01${market}`);
    expect(shareName("No", market)).toBe(`02${market}`);
    expect(parseShareName(shareName("No", market))).toEqual({ side: "No", market });
    expect(parseShareName(`03${market}`)).toBeNull();
    expect(parseShareName("01")).toBeNull();
  });

  it("parses and prints output references", () => {
    const ref = parseRef(`${"AB".repeat(32)}#3`);
    expect(ref).toEqual({ txHash: "ab".repeat(32), outputIndex: 3 });
    expect(refString(ref)).toBe(`${"ab".repeat(32)}#3`);
    expect(() => parseRef("nope#1")).toThrow();
  });
});

describe("market phases", () => {
  const datum = {
    question: "00".repeat(32),
    collateral: { policy: "", name: "" },
    unit: 2n,
    closeTime: 1000,
    resolveDeadline: 2000,
    claimDeadline: 3000,
    resolver: { kind: "key" as const, hash: "00".repeat(28) },
    feeBps: 0,
    treasury: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
    bond: 1n,
    liveness: 1,
    courtWindow: 0,
    outcome: null,
  };

  it("moves from open to closed to expired; Invalid once expired", () => {
    expect(marketPhase(datum, 999)).toBe("open");
    expect(marketPhase(datum, 1000)).toBe("closed");
    expect(marketPhase(datum, 2000)).toBe("closed");
    expect(marketPhase(datum, 2001)).toBe("expired");
    expect(settlementOutcome(datum, 2000)).toBeNull();
    expect(settlementOutcome(datum, 2001)).toBe("Invalid");
  });

  it("is settled by its recorded outcome once resolved", () => {
    const resolved = { ...datum, outcome: "NoWins" as const };
    expect(marketPhase(resolved, 0)).toBe("resolved");
    expect(settlementOutcome(resolved, 5000)).toBe("NoWins");
  });
});
