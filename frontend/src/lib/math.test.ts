import { describe, expect, it } from "vitest";

import { ada, duration, parseAda } from "./format";
import {
  burnCrosses,
  crosses,
  fee,
  fromProb,
  impliedYesAsk,
  mergeable,
  mid,
  payout,
  redemption,
  scenarios,
  surplusPerSet,
  toProb,
} from "./math";

const ADA = 1_000_000n;

describe("prices", () => {
  it("converts between base units and fractions of the unit", () => {
    expect(toProb(620_000n, ADA)).toBeCloseTo(0.62);
    expect(fromProb(0.62, ADA)).toBe(620_000n);
    expect(fromProb(0.62, 2n * ADA)).toBe(1_240_000n);
  });

  it("refuses prices outside (0, 1)", () => {
    expect(fromProb(0, ADA)).toBeNull();
    expect(fromProb(1, ADA)).toBeNull();
    expect(fromProb(-0.1, ADA)).toBeNull();
    expect(fromProb(Number.NaN, ADA)).toBeNull();
    expect(fromProb(0.0000001, ADA)).toBeNull();
  });

  it("reads a NO bid as a YES ask through a mint", () => {
    expect(impliedYesAsk(400_000n, ADA)).toBe(600_000n);
  });

  it("matches two bids that add up to a unit and keeps the surplus", () => {
    expect(crosses(620_000n, 400_000n, ADA)).toBe(true);
    expect(surplusPerSet(620_000n, 400_000n, ADA)).toBe(20_000n);
    // 100 sets of the landing example: 2 ada to the matcher.
    expect(100n * surplusPerSet(620_000n, 400_000n, ADA)).toBe(2n * ADA);
    expect(crosses(500_000n, 500_000n, ADA)).toBe(true);
    expect(crosses(620_000n, 370_000n, ADA)).toBe(false);
  });

  it("burns two asks that add up to at most a unit", () => {
    expect(burnCrosses(600_000n, 390_000n, ADA)).toBe(true);
    expect(burnCrosses(600_000n, 410_000n, ADA)).toBe(false);
  });

  it("takes the mid of the best bid and ask", () => {
    expect(mid(600_000n, 640_000n, ADA)).toBeCloseTo(0.62);
    expect(mid(null, 640_000n, ADA)).toBeCloseTo(0.64);
    expect(mid(null, null, ADA)).toBeNull();
  });
});

describe("payouts", () => {
  const terms = { unit: ADA, feeBps: 200 };

  it("pays the winning half one unit less the fee", () => {
    expect(redemption(terms, "YesWins", 1n, 0n)).toEqual({ payout: ADA, fee: 20_000n, net: 980_000n });
    expect(redemption(terms, "NoWins", 1n, 0n).net).toBe(0n);
    expect(redemption(terms, "NoWins", 3n, 5n).net).toBe(5n * 980_000n);
  });

  it("refunds half a unit per share under Invalid, with no fee", () => {
    expect(redemption(terms, "Invalid", 1n, 0n)).toEqual({ payout: 500_000n, fee: 0n, net: 500_000n });
    expect(redemption(terms, "Invalid", 3n, 4n).net).toBe(3_500_000n);
  });

  it("rounds the fee down", () => {
    expect(fee(999n, 200)).toBe(19n);
    expect(redemption({ unit: 2n, feeBps: 200 }, "YesWins", 10n, 0n)).toEqual({ payout: 20n, fee: 0n, net: 20n });
  });

  it("values a position under every outcome", () => {
    expect(scenarios(terms, 120n, 20n)).toEqual({ YesWins: 120n * 980_000n, NoWins: 20n * 980_000n, Invalid: 70n * ADA });
  });

  it("burns complete sets back for a unit each", () => {
    expect(mergeable(7n, 3n)).toBe(3n);
    expect(payout("Invalid", ADA, 3n, 3n)).toBe(3n * ADA);
  });

  it("rejects negative quantities", () => {
    expect(() => payout("YesWins", ADA, -1n, 0n)).toThrow();
  });
});

describe("formatting", () => {
  it("prints lovelace as ada", () => {
    expect(ada(2_000_000n)).toBe("2");
    expect(ada(1_500_000n)).toBe("1.5");
    expect(ada(1_234_567_000_000n)).toBe("1,234,567");
    expect(ada(1_234_567n, 2)).toBe("1.23");
    expect(ada(-500_000n)).toBe("-0.5");
  });

  it("parses ada", () => {
    expect(parseAda("1")).toBe(ADA);
    expect(parseAda("0.25")).toBe(250_000n);
    expect(parseAda("1,000.5")).toBe(1_000_500_000n);
    expect(parseAda("1.1234567")).toBeNull();
    expect(parseAda("abc")).toBeNull();
  });

  it("prints durations", () => {
    expect(duration(7_200_000)).toBe("2h");
    expect(duration(432_000_000)).toBe("5d");
    expect(duration(90_000)).toBe("1m 30s");
  });
});
