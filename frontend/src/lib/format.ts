// Display helpers. Amounts are bigint base units; lovelace render as ada.

export const LOVELACE_PER_ADA = 1_000_000n;

/** Group the integer part with thin separators. */
function group(int: string): string {
  return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Lovelace as ada, trimmed: 2_000_000n → "2", 1_500_000n → "1.5",
 * 1_234_567n → "1.234567". `maxDecimals` rounds down for compact readouts.
 */
export function ada(lovelace: bigint, maxDecimals = 6): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  let frac = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0").slice(0, Math.max(0, maxDecimals));
  frac = frac.replace(/0+$/, "");
  const text = group(whole.toString()) + (frac ? `.${frac}` : "");
  return negative ? `-${text}` : text;
}

/** "12.5 ₳". */
export const adaLabel = (lovelace: bigint, maxDecimals = 6): string => `${ada(lovelace, maxDecimals)} ₳`;

/** Ada text (e.g. "1.25") to lovelace; null when malformed or more than 6 decimals. */
export function parseAda(text: string): bigint | null {
  const t = text.trim().replace(/,/g, "");
  const m = /^(\d+)(?:\.(\d{0,6}))?$/.exec(t);
  if (!m) return null;
  return BigInt(m[1]!) * LOVELACE_PER_ADA + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/** A whole number of shares from text, or null. */
export function parseCount(text: string): bigint | null {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d+$/.test(t)) return null;
  return BigInt(t);
}

export const count = (n: bigint | number): string => group(n.toString());

/** A probability-style price: 0.62. */
export const prob = (p: number, digits = 2): string => (Number.isFinite(p) ? p.toFixed(digits) : "–");

export const pct = (p: number, digits = 2): string => `${(p * 100).toFixed(digits)}%`;

/** First and last characters of a hash or address. */
export function short(text: string, head = 8, tail = 6): string {
  if (text.length <= head + tail + 1) return text;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
  hour12: false,
});

/** "20 Dec 2026, 21:44 UTC". */
export const utc = (ms: number): string => `${DATE.format(new Date(ms))} UTC`;

/** A duration in ms as "2d 4h", "3h 12m", "45m 10s" or "12s". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return sec > 0 ? `${m}m ${sec}s` : `${m}m`;
  return `${sec}s`;
}

/** "in 3h 12m" / "3h 12m ago". */
export function relative(target: number, now: number): string {
  const diff = target - now;
  return diff >= 0 ? `in ${duration(diff)}` : `${duration(-diff)} ago`;
}

/** Basis points as a percentage: 200 → "2%". */
export const bps = (value: number): string => `${(value / 100).toFixed(value % 100 === 0 ? 0 : 2)}%`;
