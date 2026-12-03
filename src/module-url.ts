/** Tests whether a CDN import is a URL path rather than a bare npm specifier. */
export function isCdnUrlPath(specifier: string): boolean {
  return specifier.startsWith("/") || /^\.{1,2}(?:\/|$)/u.test(specifier);
}

/** Resolves a path against the response URL, including jsDelivr's implicit raw npm entry. */
export function resolveCdnUrlPath(specifier: string, importer: string): URL {
  const base = new URL(importer);
  // jsDelivr can return a package's entry without redirecting the package-root URL.
  // Keep the package segment when the response imports a sibling of that implicit entry.
  if (base.hostname === "cdn.jsdelivr.net" && /^\/npm\/(?:@[^/]+\/)?[^/]+$/u.test(base.pathname)) {
    base.pathname += "/";
  }
  return new URL(specifier, base);
}
