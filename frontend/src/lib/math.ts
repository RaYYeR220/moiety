// Price and payout arithmetic for display and order entry. Prices are
// collateral base units per share; a market's `unit` is what one winning share
// pays (before the fee). The settlement rules mirror spec/shares.md §5–6:
//   YesWins → each YES pays one unit, NO nothing;
//   NoWins  → each NO pays one unit, YES nothing;
//   Invalid → every share pays half a unit, with no fee;
//   the fee is floor(payout × fee_bps / 10000), on winning payouts only.

export type Outcome = "YesWins" | "NoWins" | "Invalid";

export const BPS = 10_000n;

/** A price as a fraction of the unit (0.62 for 620_000 of a 1_000_000 unit). */
export function toProb(price: bigint, unit: bigint): number {
  if (unit <= 0n) return Number.NaN;
  return Number(price) / Number(unit);
}

/**
 * A fraction of the unit as a whole price in base units, rounded to the
 * nearest unit and kept strictly inside (0, unit). Null when out of range.
 */
export function fromProb(p: number, unit: bigint): bigint | null {
  if (!Number.isFinite(p) || p <= 0 || p >= 1 || unit <= 1n) return null;
  const price = BigInt(Math.round(p * Number(unit)));
  if (price <= 0n || price >= unit) return null;
  return price;
}

/** A NO bid at `noPrice` is a YES ask at `unit − noPrice` through a mint-match. */
export const impliedYesAsk = (noBidPrice: bigint, unit: bigint): bigint => unit - noBidPrice;
/** A YES bid at `yesPrice` is a NO ask at `unit − yesPrice` through a mint-match. */
export const impliedNoAsk = (yesBidPrice: bigint, unit: bigint): bigint => unit - yesBidPrice;

/** Whether a YES bid and a NO bid can be matched by minting complete sets. */
export const crosses = (yesBid: bigint, noBid: bigint, unit: bigint): boolean => yesBid + noBid >= unit;

/** What the matcher keeps per set minted: yes + no − unit (never negative when they cross). */
export const surplusPerSet = (yesBid: bigint, noBid: bigint, unit: bigint): bigint => yesBid + noBid - unit;

/** Whether a YES ask and a NO ask can be bought together and burned for a unit at a profit (or at par). */
export const burnCrosses = (yesAsk: bigint, noAsk: bigint, unit: bigint): boolean => yesAsk + noAsk <= unit;

export const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const maxBig = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** Collateral owed for `yes` YES and `no` NO shares under `outcome`, before any fee. */
export function payout(outcome: Outcome, unit: bigint, yes: bigint, no: bigint): bigint {
  if (yes < 0n || no < 0n) throw new Error("Share quantities must not be negative");
  switch (outcome) {
    case "YesWins":
      return yes * unit;
    case "NoWins":
      return no * unit;
    case "Invalid":
      return ((yes + no) * unit) / 2n;
  }
}

/** The fee a market keeps from a winning payout: floor(payout × fee_bps / 10000). */
export const fee = (amount: bigint, feeBps: number): bigint => (amount * BigInt(feeBps)) / BPS;

/** What redeeming pays out under `outcome`: payout, the fee kept, and the net. */
export function redemption(
  terms: { unit: bigint; feeBps: number },
  outcome: Outcome,
  yes: bigint,
  no: bigint,
): { payout: bigint; fee: bigint; net: bigint } {
  const gross = payout(outcome, terms.unit, yes, no);
  const kept = outcome === "Invalid" ? 0n : fee(gross, terms.feeBps);
  return { payout: gross, fee: kept, net: gross - kept };
}

/** The net payout of a position under each outcome. */
export function scenarios(terms: { unit: bigint; feeBps: number }, yes: bigint, no: bigint): Record<Outcome, bigint> {
  return {
    YesWins: redemption(terms, "YesWins", yes, no).net,
    NoWins: redemption(terms, "NoWins", yes, no).net,
    Invalid: redemption(terms, "Invalid", yes, no).net,
  };
}

/** Complete sets a position can burn back for one unit each before settlement. */
export const mergeable = (yes: bigint, no: bigint): bigint => minBig(yes, no);

/** Cost of buying `quantity` shares at `price`. */
export const cost = (quantity: bigint, price: bigint): bigint => quantity * price;

/** The mid of the best bid and the best ask as a fraction of the unit, or null. */
export function mid(bestBid: bigint | null, bestAsk: bigint | null, unit: bigint): number | null {
  if (bestBid !== null && bestAsk !== null) return (toProb(bestBid, unit) + toProb(bestAsk, unit)) / 2;
  if (bestBid !== null) return toProb(bestBid, unit);
  if (bestAsk !== null) return toProb(bestAsk, unit);
  return null;
}
