/** Reports whether a response is a provider's own build, whose imports are final URLs to use as written. */
export function isProviderBuiltModuleUrl(url: URL): boolean {
  if (url.hostname === "cdn.jsdelivr.net") return url.pathname.endsWith("/+esm");
  if (url.hostname === "esm.sh" || url.hostname === "esm.unpkg.com") {
    return !url.searchParams.has("raw");
  }
  return false;
}
