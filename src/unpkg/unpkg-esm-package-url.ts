import type { ProviderPackageUrl } from "../cdn-provider";

/** The host on which UNPKG builds packages into ES modules. */
export const UNPKG_ESM_HOST = "esm.unpkg.com";

const UNPKG_ESM_PACKAGE = /^\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/u;

/** A package URL of esm.unpkg.com, with the subpath that follows the version. */
export interface UnpkgEsmPackageUrl extends ProviderPackageUrl {
  subpath: string;
}

/** Reads the package of an esm.unpkg.com URL such as `/react@19.3.1` or `/preact@10.26.9/hooks`. */
export function readUnpkgEsmPackageUrl(url: URL): UnpkgEsmPackageUrl | undefined {
  if (url.hostname !== UNPKG_ESM_HOST) return undefined;
  const [, name, version, subpath = ""] = UNPKG_ESM_PACKAGE.exec(url.pathname) ?? [];
  if (!name || !version) return undefined;
  return {
    name,
    requested: decodeURIComponent(version),
    subpath,
    withVersion(pinned) {
      const pinnedUrl = new URL(url);
      pinnedUrl.pathname = `/${name}@${pinned}${subpath}`;
      return pinnedUrl;
    },
  };
}
