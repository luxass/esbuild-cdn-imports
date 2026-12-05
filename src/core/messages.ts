import type { PartialMessage, PluginBuild, OnResolveResult } from "esbuild";

/**
 * An error for a failure that the plugin expects: a request that fails or that an option
 * refuses, a limit, an import or a `package.json` that the plugin does not accept. Its message
 * says what failed. The hooks turn it into a build error on the import that caused it, without
 * the stack of the plugin. Any other error that leaves a hook is a fault in the plugin and
 * keeps its stack.
 */
export class CdnImportsError extends Error {
  override name = "CdnImportsError";
}

/**
 * A request that the plugin did not make or did not finish, because the `network` option
 * refuses the URL or because the build reached one of its `limits`. A step that treats a
 * failed request as "this file does not exist" must not treat this error so: it throws it again.
 */
export class CdnRequestError extends CdnImportsError {
  override name = "CdnRequestError";
}

/**
 * A request that `cache.offline` refused because the cache holds no answer for its URL. The
 * search for an omitted extension reads it as a missing file; anywhere else it fails the build.
 */
export class CdnOfflineCacheMissError extends CdnRequestError {
  override name = "CdnOfflineCacheMissError";
}

/** Throws the error again when the `network` or `limits` option stopped a request; any other error is left to the caller. */
export function rethrowCdnRequestError(error: unknown): void {
  if (error instanceof CdnRequestError) throw error;
}

/** Throws the error again when the plugin wrote it for the user; any other error is left to the caller. */
export function rethrowCdnImportsError(error: unknown): void {
  if (error instanceof CdnImportsError) throw error;
}

// C0 and C1 control characters and DEL, and the two line separators that are not in that class.
const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/gu;

/**
 * Writes each control character of a message text as `\u{…}`. A message holds text from a
 * package and from a CDN: an import specifier, the `name` of a `package.json`, the body of an
 * error response. esbuild prints the text as it is, and a terminal runs the escape sequences
 * in it.
 */
export function escapeControlCharacters(text: string): string {
  return text.replace(
    CONTROL_CHARACTER,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/** Shortens a URL for a message: a URL can hold a megabyte of text from a `package.json`. */
export function shortenUrlForMessage(url: string): string {
  const MAX_LENGTH = 300;
  return url.length > MAX_LENGTH ? `${url.slice(0, MAX_LENGTH)}… (${url.length} characters)` : url;
}

/** The warnings and errors of the result of any esbuild hook. */
interface HookMessages {
  warnings?: PartialMessage[];
  errors?: PartialMessage[];
}

function escapeMessages(messages: PartialMessage[]): PartialMessage[] {
  return messages.map((message) =>
    message.text === undefined
      ? message
      : { ...message, text: escapeControlCharacters(message.text) },
  );
}

function escapeResultMessages<Result extends HookMessages>(
  result: Result | null | undefined,
): Result | null | undefined {
  if (!result || (!result.warnings && !result.errors)) return result;
  return {
    ...result,
    ...(result.warnings ? { warnings: escapeMessages(result.warnings) } : {}),
    ...(result.errors ? { errors: escapeMessages(result.errors) } : {}),
  };
}

// Node's URL parser throws this for a URL that it cannot read, with the text as `input`.
function readInvalidUrl(error: unknown): string | undefined {
  if (!(error instanceof TypeError)) return undefined;
  const { code, input } = error as TypeError & { code?: unknown; input?: unknown };
  return code === "ERR_INVALID_URL" && typeof input === "string" ? input : undefined;
}

/**
 * Runs one hook of the plugin and makes its messages safe to print. Each hook in `src/index.ts`
 * goes through this function:
 * - The control characters in each warning and error text are escaped.
 * - A `CdnImportsError` becomes a build error with its message and no stack. esbuild puts the
 *   error on the import that caused the hook to run. The error object is the `detail` of the
 *   message, for the code that called the build.
 * - An import that is not a valid URL becomes such an error too.
 */
async function runHookWithSafeMessages<Result extends HookMessages>(
  run: () => Result | null | undefined | void | Promise<Result | null | undefined | void>,
): Promise<Result | null | undefined> {
  try {
    return escapeResultMessages((await run()) ?? undefined);
  } catch (error) {
    if (error instanceof CdnImportsError) {
      // esbuild hands `detail` to the caller of the build: the error with its cause.
      return {
        errors: [{ text: escapeControlCharacters(error.message), detail: error }],
      } as Result;
    }
    const invalidUrl = readInvalidUrl(error);
    if (invalidUrl === undefined) throw error;
    const text = `Cannot resolve ${JSON.stringify(shortenUrlForMessage(invalidUrl))}: it is not a valid URL.`;
    return { errors: [{ text: escapeControlCharacters(text) }] } as Result;
  }
}

/**
 * Returns the `PluginBuild` of esbuild with hook functions that run each callback through
 * `runHookWithSafeMessages`. Everything else of the build is as esbuild gave it.
 */
export function withSafeHookMessages(build: PluginBuild): PluginBuild {
  return {
    ...build,
    onStart: (callback) => build.onStart(() => runHookWithSafeMessages(callback)),
    onEnd: (callback) => build.onEnd((result) => runHookWithSafeMessages(() => callback(result))),
    onResolve: (options, callback) =>
      build.onResolve(options, (args) => runHookWithSafeMessages(() => callback(args))),
    onLoad: (options, callback) =>
      build.onLoad(options, (args) => runHookWithSafeMessages(() => callback(args))),
  };
}

/** The warnings and errors that one resolve step adds to esbuild's resolve result. */
export type PackageResolveMessages = Pick<OnResolveResult, "warnings" | "errors">;

/** Adds the warnings and errors of resolve steps to a resolve result; a result without messages stays as it is. */
export function addPackageResolveMessages(
  result: OnResolveResult,
  ...messages: Array<PackageResolveMessages | undefined>
): OnResolveResult {
  const warnings = [...(result.warnings ?? []), ...messages.flatMap((it) => it?.warnings ?? [])];
  const errors = [...(result.errors ?? []), ...messages.flatMap((it) => it?.errors ?? [])];
  return {
    ...result,
    ...(warnings.length ? { warnings } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

/** Reports whether resolve steps gave an error, after which the build fails and the package need not be requested. */
export function hasPackageResolveErrors(
  ...messages: Array<PackageResolveMessages | undefined>
): boolean {
  return messages.some((it) => (it?.errors?.length ?? 0) > 0);
}

/** Writes values in quotes, as an error message lists what an option accepts: `"esm", "jsdelivr"`. */
export function listQuoted(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(", ");
}

/** Tests for an object as JSON or an options object holds one: not `null`, and not an array. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Throws when an object option has a key that it does not know. A misspelled key, such as
 * "host" for "hosts", would otherwise leave the default in place without a word.
 */
export function checkOptionKeys(option: string, value: object, keys: readonly string[]): void {
  const unknownKey = Object.keys(value).find((key) => !keys.includes(key));
  if (unknownKey === undefined) return;
  throw new Error(
    `Unknown key in the "${option}" option: ${JSON.stringify(unknownKey)}. Use one of ${listQuoted(keys)}.`,
  );
}
