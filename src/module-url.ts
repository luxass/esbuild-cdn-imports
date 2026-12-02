/** Tests whether a CDN import is a URL path rather than a bare npm specifier. */
export function isCdnUrlPath(specifier: string): boolean {
  return specifier.startsWith("/") || /^\.{1,2}(?:\/|$)/u.test(specifier);
}

/** Resolves a path against the response URL, including jsDelivr's implicit entry of a package root URL. */
export function resolveCdnUrlPath(specifier: string, importer: string): URL {
  const base = new URL(importer);
  // jsDelivr can return a package's entry without redirecting the package-root URL.
  // Keep the package segment when the response imports a sibling of that implicit entry.
  if (base.hostname === "cdn.jsdelivr.net" && /^\/npm\/(?:@[^/]+\/)?[^/]+$/u.test(base.pathname)) {
    base.pathname += "/";
  }
  // whatwg-url requires ".//URL-impl.js". A file system ignores the doubled slash; a CDN does not.
  // "//host/path" is a protocol-relative URL and stays as written.
  const suffixStart = specifier.search(/[?#]/u);
  const path = suffixStart === -1 ? specifier : specifier.slice(0, suffixStart);
  const collapsed = specifier.startsWith("//")
    ? specifier
    : path.replace(/\/{2,}/gu, "/") + specifier.slice(path.length);
  return new URL(collapsed, base);
}
