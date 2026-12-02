/**
 * Reports whether a CDN response is the provider's own build of a package.
 * Such a build imports its dependencies through final URLs, so they are used as written.
 */
export function isProviderBuiltModuleUrl(url: URL): boolean {
  if (url.hostname === "cdn.jsdelivr.net") return url.pathname.endsWith("/+esm");
  if (url.hostname === "esm.sh" || url.hostname === "esm.unpkg.com") {
    return !url.searchParams.has("raw");
  }
  return false;
}
