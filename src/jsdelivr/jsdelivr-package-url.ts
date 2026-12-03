import type { ProviderPackageUrl } from "../cdn-provider";

const JSDELIVR_NPM_PREFIX = /^\/npm\//u;
const JSDELIVR_PACKAGE_BUILD = /^(\/npm\/)((?:@[^/@]+\/)?[^/@]+)@([^/]+)((?:\/.*)?\/\+esm)$/u;
const JSDELIVR_PACKAGE_ROOT = /^\/npm\/(?:@[^/]+\/)?[^/]+$/u;

/** Removes the leading `/npm/` of a jsDelivr path, which leaves a package specifier path. */
export function stripJsdelivrNpmPrefix(pathname: string): string {
  return pathname.replace(JSDELIVR_NPM_PREFIX, "/");
}

/** Reads the package of a jsDelivr build URL such as `/npm/react@19.0.0/+esm`; a published file names none. */
export function readJsdelivrBuiltPackageUrl(url: URL): ProviderPackageUrl | undefined {
  const [, prefix, name, version, rest] = JSDELIVR_PACKAGE_BUILD.exec(url.pathname) ?? [];
  if (!prefix || !name || !version || !rest) return undefined;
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

/** Returns the base for relative imports of a package root URL, which jsDelivr answers with the entry file and no redirect. */
export function readJsdelivrRelativeImportBase(responseUrl: URL): URL | undefined {
  if (!JSDELIVR_PACKAGE_ROOT.test(responseUrl.pathname)) return undefined;
  // Keep the package segment when the response imports a sibling of that implicit entry.
  const base = new URL(responseUrl);
  base.pathname += "/";
  return base;
}
