// Cardano mainnet epochs (Shelley onwards): five days, epoch 208 starting
// 2020-07-29 21:44:51 UTC.

const SHELLEY_EPOCH = 208;
const SHELLEY_START_MS = Date.UTC(2020, 6, 29, 21, 44, 51);
export const EPOCH_MS = 432_000_000;

/** When a mainnet epoch starts (POSIX ms). */
export const epochStart = (epoch: number): number => SHELLEY_START_MS + (epoch - SHELLEY_EPOCH) * EPOCH_MS;

/** When a mainnet epoch ends, which is when the next one starts. */
export const epochEnd = (epoch: number): number => epochStart(epoch + 1);

/** The mainnet epoch holding a time. */
export const epochAt = (ms: number): number => SHELLEY_EPOCH + Math.floor((ms - SHELLEY_START_MS) / EPOCH_MS);
