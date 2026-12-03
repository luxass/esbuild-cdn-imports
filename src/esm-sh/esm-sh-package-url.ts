import type { ProviderPackageUrl } from "../cdn-provider";

const ESM_SH_PACKAGE = /^(\/\*?)((?:@[^/@]+\/)?[^/@*]+)@([^/]+)(\/.*)?$/u;
// esm.sh build output lives under a target segment: /react@19.1.0/es2022/react.mjs.
const ESM_SH_BUILD_OUTPUT = /^\/(?:es\d{4}|esnext|deno|denonext|node|X-[\w-]+)\//u;

/** Reads the package of an esm.sh package URL such as `/react@>=18.0.0?target=es2022`; a build output path names none. */
export function readEsmShBuiltPackageUrl(url: URL): ProviderPackageUrl | undefined {
  const [, prefix, name, version, rest = ""] = ESM_SH_PACKAGE.exec(url.pathname) ?? [];
  if (prefix === undefined || !name || !version) return undefined;
  // A build output path belongs to the package URL that re-exported it, which was pinned already.
  if (ESM_SH_BUILD_OUTPUT.test(rest)) return undefined;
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
