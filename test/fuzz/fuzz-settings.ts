const DEFAULT_SEED = 0x6d2b79f5;
const DEFAULT_RUNS = 100;

function readInteger(key: string, fallback: number, min: number, max: number): number {
  const value = process.env[key];
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

/** Returns the default fuzz budget or the seed and path of a replay. */
export function readCdnFuzzSettings() {
  return {
    seed: readInteger("CDN_FUZZ_SEED", DEFAULT_SEED, -2_147_483_648, 2_147_483_647),
    numRuns: readInteger("CDN_FUZZ_RUNS", DEFAULT_RUNS, 1, 10_000),
    path: process.env.CDN_FUZZ_PATH,
  };
}
