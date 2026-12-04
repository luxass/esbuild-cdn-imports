/** Matches import specifiers that are already absolute `http:` or `https:` URLs. */
export const URL_RE = /^https?:\/\//;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;
// "C:\\project\\file.js" starts like a URL with the scheme "c:", and is a path of the file system.
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/iu;

function matchesExternalPattern(pattern: string, specifier: string): boolean {
  const [prefix = "", suffix = ""] = pattern.split("*", 2);
  return (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  );
}

/** Tests a specifier against `external` entries: an exact name, a subpath of it, or an esbuild `*` pattern. */
export function isExternalImport(specifier: string, externals: readonly string[]): boolean {
  return externals.some((entry) =>
    entry.includes("*")
      ? matchesExternalPattern(entry, specifier)
      : entry === specifier || specifier.startsWith(`${entry}/`),
  );
}

/** Tests for a specifier such as `node:fs` or `cloudflare:email`, which names no npm package. */
export function isRuntimeSchemeImport(specifier: string): boolean {
  return (
    URL_SCHEME.test(specifier) && !URL_RE.test(specifier) && !WINDOWS_DRIVE_PATH.test(specifier)
  );
}

/**
 * Tests for a URL that a `url()` token of a stylesheet names with its host: `https://host/a.png`
 * or `//host/a.png`. esbuild keeps such a token in the output, and so does the plugin.
 */
export function isAbsoluteUrlToken(specifier: string): boolean {
  return URL_RE.test(specifier) || specifier.startsWith("//");
}

/**
 * Writes the warning for an import with a scheme that only a runtime knows, such as
 * `cloudflare:email`. The import stays external, in a file of the user and in a package.
 */
export function warnRuntimeSchemeImport(specifier: string): string {
  return `"${specifier}" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild's "external" option to remove this warning.`;
}
