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

/** The package that a provider URL names in specifier form, such as `/npm/react@19.0.0/+esm`. */
export interface ProviderPackageUrl {
  name: string;
  /** The version, tag, or range in the URL, decoded. */
  requested: string;
  /** Returns the same URL for another version of the package. */
  withVersion: (version: string) => URL;
}

/** Reads the package that a provider URL names; a build output path or a published file names none. */
export function readProviderPackageUrl(url: URL): ProviderPackageUrl | undefined {
  let named: RegExpExecArray | null = null;
  if (url.hostname === "cdn.jsdelivr.net") {
    named = JSDELIVR_PACKAGE_BUILD.exec(url.pathname);
  } else if (url.hostname === "esm.sh") {
    named = ESM_SH_PACKAGE.exec(url.pathname);
    // A build output path belongs to the package URL that re-exported it, which was pinned already.
    if (named?.[4] && ESM_SH_BUILD_OUTPUT.test(named[4])) named = null;
  }
  const [, prefix, name, version, rest = ""] = named ?? [];
  if (!prefix || !name || !version) return undefined;
  return {
    name,
    requested: decodeURIComponent(version),
    withVersion(pinned) {
      const pinnedUrl = new URL(url);
      pinnedUrl.pathname = `${prefix}${name}@${pinned}${rest}`;
      return pinnedUrl;
    },
  };
}
