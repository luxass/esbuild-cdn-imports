/** Matches import specifiers that are already absolute `http:` or `https:` URLs. */
export const URL_RE = /^https?:\/\//;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;

/** Returns the matching externals entry when the specifier is that entry or a subpath of it. */
export function isExternalImport(module: string, external: string[]) {
  if (!Array.isArray(external)) {
    throw new TypeError("external must be an array");
  }

  return external.find((it) => it === module || module.startsWith(`${it}/`));
}

/** Tests for a specifier such as `node:fs` or `cloudflare:email`, which names no npm package. */
export function isRuntimeSchemeImport(specifier: string): boolean {
  return URL_SCHEME.test(specifier) && !URL_RE.test(specifier);
}
