import { pinSatisfiesRequest } from "./package-versions";

/** Reports whether a response is a provider's own build, whose imports are final URLs to use as written. */
export function isProviderBuiltModuleUrl(url: URL): boolean {
  if (url.hostname === "cdn.jsdelivr.net") return url.pathname.endsWith("/+esm");
  if (url.hostname === "esm.sh" || url.hostname === "esm.unpkg.com") {
    return !url.searchParams.has("raw");
  }
  return false;
}

const JSDELIVR_PACKAGE_BUILD = /^(\/npm\/)((?:@[^/@]+\/)?[^/@]+)@([^/]+)((?:\/.*)?\/\+esm)$/u;
const ESM_SH_PACKAGE = /^(\/\*?)((?:@[^/@]+\/)?[^/@*]+)@([^/]+)(\/.*)?$/u;
// esm.sh build output lives under a target segment: /react@19.1.0/es2022/react.mjs.
const ESM_SH_BUILD_OUTPUT = /^\/(?:es\d{4}|esnext|deno|denonext|node|X-[\w-]+)\//u;

/** A provider URL after pinning, or the package whose pin did not fit the version it names. */
export interface PinnedProviderUrl {
  url: URL;
  unpinned?: { name: string; pin: string; requested: string };
}

/** Applies a compatible `versions` pin to a provider URL that names a package, such as `/npm/react@19.0.0/+esm`. */
export function pinProviderPackageUrl(
  url: URL,
  versions: Record<string, string>,
): PinnedProviderUrl {
  let named: RegExpExecArray | null = null;
  if (url.hostname === "cdn.jsdelivr.net") {
    named = JSDELIVR_PACKAGE_BUILD.exec(url.pathname);
  } else if (url.hostname === "esm.sh") {
    named = ESM_SH_PACKAGE.exec(url.pathname);
    // A build output path belongs to the package URL that re-exported it, which was pinned already.
    if (named?.[4] && ESM_SH_BUILD_OUTPUT.test(named[4])) named = null;
  }
  const [, prefix, name, version, rest = ""] = named ?? [];
  const pin = name === undefined ? undefined : versions[name];
  if (!prefix || !name || !version || !pin) return { url };
  const requested = decodeURIComponent(version);
  if (requested === pin) return { url };
  // The library was built for another major version; the pinned one would break it.
  if (!pinSatisfiesRequest(pin, requested)) return { url, unpinned: { name, pin, requested } };
  const pinned = new URL(url);
  pinned.pathname = `${prefix}${name}@${pin}${rest}`;
  return { url: pinned };
}
