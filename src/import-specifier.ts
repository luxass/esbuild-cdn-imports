/** Matches import specifiers that are already absolute `http:` or `https:` URLs. */
export const URL_RE = /^https?:\/\//;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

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
  return URL_SCHEME.test(specifier) && !URL_RE.test(specifier);
}
