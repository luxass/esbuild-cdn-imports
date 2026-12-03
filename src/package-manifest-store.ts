import type { SupportedCDNS } from "cdn-resolve";

import { buildCdnPackageUrl } from "./cdn-package-url";
import type { CdnPackageManifest } from "./package-entries";

/** Fetches `package.json` files from one CDN and keeps them for the life of the store. */
export interface PackageManifestStore {
  /** Rejects when the CDN does not answer with a successful `package.json` response. */
  get(packageName: string, version: string): Promise<CdnPackageManifest>;
}

/** Creates an empty `package.json` cache; failed requests are not cached and are tried again. */
export function createPackageManifestStore(cdn: SupportedCDNS): PackageManifestStore {
  // keep track of package.json contents to avoid refetching
  const packageJsonCache = new Map<string, CdnPackageManifest>();

  async function getPackageJson(packageName: string, version: string) {
    const cacheKey = `${packageName}@${version}`;
    const cached = packageJsonCache.get(cacheKey);
    if (cached) return cached;

    const url = buildCdnPackageUrl(cdn, `${packageName}@${version}/package.json`);

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch package.json for ${packageName}@${version}: ${res.status}`);
    }

    const pkg = (await res.json()) as CdnPackageManifest;
    packageJsonCache.set(cacheKey, pkg);
    return pkg;
  }

  return { get: getPackageJson };
}
