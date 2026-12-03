import type { PartialMessage, PluginBuild } from "esbuild";

import { CdnImportsError } from "./plugin-error";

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
export async function runHookWithSafeMessages<Result extends HookMessages>(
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
