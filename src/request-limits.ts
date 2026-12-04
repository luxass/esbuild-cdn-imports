import { shortenUrlForMessage } from "./plugin-messages";

/**
 * How much one build can spend on requests. Each limit belongs to one build: a build starts at
 * zero, also a rebuild in watch and serve mode, and one build does not use up the limit of
 * another. A build that reaches a limit fails with an error that names the limit.
 */
export interface LimitsOptions {
  /**
   * The time in milliseconds for one attempt of one request: its redirects, the response
   * headers, and the whole body. An attempt that takes longer counts as failed, and the plugin
   * tries such a request one more time.
   * @default 30000
   */
  requestTimeout?: number;

  /**
   * The time in milliseconds for all requests of one build, from the start of the build. After
   * it, each request of the build fails. It does not stop esbuild itself. `Infinity` sets no
   * limit.
   * @default Infinity
   */
  buildTimeout?: number;

  /**
   * The number of requests of one build. Each attempt, each step of a redirect, and each
   * request for a file that does not exist counts.
   * @default 10000
   */
  maxRequests?: number;

  /**
   * The size in bytes of one response body, after decompression. The plugin stops the download
   * when the body is larger.
   * @default 104857600 (100 MiB)
   */
  maxResponseBytes?: number;

  /**
   * The size in bytes of all response bodies of one build. `Infinity` sets no limit.
   * @default Infinity
   */
  maxTotalBytes?: number;

  /**
   * The length in characters of a URL that the plugin requests.
   * @default 8192
   */
  maxUrlLength?: number;

  /**
   * The number of redirects that one request can follow. `0` follows no redirect: an answer
   * that is a redirect is then an error.
   * @default 10
   */
  maxRedirects?: number;

  /**
   * The number of requests that one build makes at the same time.
   * @default 24
   */
  concurrentRequests?: number;
}

/** The `limits` option with its defaults applied; `Infinity` means that a limit is off. */
export type RequestLimits = Required<LimitsOptions>;

/** The name of one setting of the `limits` option. */
export type RequestLimitName = keyof LimitsOptions;

/** The limits of a build that sets none. */
export const DEFAULT_REQUEST_LIMITS: RequestLimits = {
  requestTimeout: 30_000,
  buildTimeout: Infinity,
  maxRequests: 10_000,
  maxResponseBytes: 100 * 1024 * 1024,
  maxTotalBytes: Infinity,
  maxUrlLength: 8192,
  maxRedirects: 10,
  concurrentRequests: 24,
};

// The limits that have no default value can be turned off again with `Infinity`.
const LIMITS_THAT_CAN_BE_OFF: readonly RequestLimitName[] = ["buildTimeout", "maxTotalBytes"];
// 0 is a value of its own for this limit: follow no redirect. For each other limit, 0 would
// refuse every request, which is never what a build wants.
const LIMITS_THAT_CAN_BE_ZERO: readonly RequestLimitName[] = ["maxRedirects"];
const TIME_LIMITS: readonly RequestLimitName[] = ["requestTimeout", "buildTimeout"];
// A timer of Node takes at most this many milliseconds, about 24 days.
const MAX_TIMER_MILLISECONDS = 2_147_483_647;

function describeValidLimit(name: RequestLimitName): string {
  if (LIMITS_THAT_CAN_BE_ZERO.includes(name)) return "a whole number, 0 or above";
  const number = TIME_LIMITS.includes(name)
    ? `a number of milliseconds above 0 and at most ${MAX_TIMER_MILLISECONDS}`
    : "a whole number above 0";
  return LIMITS_THAT_CAN_BE_OFF.includes(name) ? `${number}, or Infinity for no limit` : number;
}

function isValidLimit(name: RequestLimitName, value: unknown): value is number {
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) return false;
  if (value === 0) return LIMITS_THAT_CAN_BE_ZERO.includes(name);
  if (value === Infinity) return LIMITS_THAT_CAN_BE_OFF.includes(name);
  return TIME_LIMITS.includes(name) ? value <= MAX_TIMER_MILLISECONDS : Number.isInteger(value);
}

/** Checks the `limits` option and applies its defaults; throws an error that names the setting when a value is not valid. */
export function resolveRequestLimits(limits: unknown): RequestLimits {
  if (limits === undefined) return DEFAULT_REQUEST_LIMITS;
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) {
    throw new Error(
      `Unknown limits setting in the "limits" option: ${JSON.stringify(limits)}. Use an object such as { maxRequests: 500 }.`,
    );
  }
  const names = Object.keys(DEFAULT_REQUEST_LIMITS) as RequestLimitName[];
  const resolved = { ...DEFAULT_REQUEST_LIMITS };
  for (const [key, value] of Object.entries(limits)) {
    // A misspelled key, such as "maxRequest", would otherwise leave the default in place without a word.
    if (!names.includes(key as RequestLimitName)) {
      throw new Error(
        `Unknown key in the "limits" option: ${JSON.stringify(key)}. Use ${names.map((name) => `"${name}"`).join(", ")}.`,
      );
    }
    const name = key as RequestLimitName;
    // A key that is present but undefined leaves the default in place.
    if (value === undefined) continue;
    if (!isValidLimit(name, value)) {
      // JSON has no text for Infinity and NaN.
      const written = typeof value === "number" ? String(value) : JSON.stringify(value);
      throw new Error(
        `Unknown limit in the "limits.${name}" option: ${written}. Use ${describeValidLimit(name)}.`,
      );
    }
    resolved[name] = value;
  }
  return resolved;
}

/**
 * Writes the build error for a request that reached a limit. It names the URL, the limit and
 * its value, what happened, and the option that changes the limit. `detail` is a sentence
 * without its final period, such as `the response is larger than 100 bytes`.
 */
export function describeLimitReached(
  name: RequestLimitName,
  limits: RequestLimits,
  url: string,
  detail: string,
): string {
  return `The request for ${shortenUrlForMessage(url)} reached the limit "limits.${name}" (${limits[name]}): ${detail}. To change the limit, set "limits.${name}" in the plugin options.`;
}
