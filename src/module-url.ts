import { findCdnProviderByUrl } from "./cdn-provider-registry";

/** Tests whether a CDN import is a URL path rather than a bare npm specifier. */
export function isCdnUrlPath(specifier: string): boolean {
  return specifier.startsWith("/") || /^\.{1,2}(?:\/|$)/u.test(specifier);
}

/** Resolves a path against the response URL, or against the base that its provider gives for it. */
export function resolveCdnUrlPath(specifier: string, importer: string): URL {
  const responseUrl = new URL(importer);
  const base =
    findCdnProviderByUrl(responseUrl)?.readRelativeImportBase?.(responseUrl) ?? responseUrl;
  // whatwg-url requires ".//URL-impl.js". A file system ignores the doubled slash; a CDN does not.
  // "//host/path" is a protocol-relative URL and stays as written.
  const suffixStart = specifier.search(/[?#]/u);
  const path = suffixStart === -1 ? specifier : specifier.slice(0, suffixStart);
  const collapsed = specifier.startsWith("//")
    ? specifier
    : path.replace(/\/{2,}/gu, "/") + specifier.slice(path.length);
  return new URL(collapsed, base);
}
