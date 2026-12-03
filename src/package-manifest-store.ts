import type { SupportedCDNS } from "cdn-resolve";

import { fetchFromCdn } from "./cdn-fetch";
import { buildCdnPackageUrl } from "./cdn-package-url";
import type { CdnPackageManifest } from "./package-entries";
import { isExactNpmVersion } from "./package-versions";

/** Fetches `package.json` files from one CDN and keeps each answer, including a failure, for one build. */
export interface PackageManifestStore {
  /** Rejects when the CDN does not answer with a successful `package.json` response. */
  get(packageName: string, version: string): Promise<CdnPackageManifest>;
  /** Turns a tag or range into the version the CDN reports; returns the input if it cannot. */
  resolveExactVersion(packageName: string, version: string): Promise<string>;
  /** Forgets every answer, so that a rebuild sees what a tag or range resolves to now. */
  clear(): void;
}

/** Creates an empty `package.json` cache; concurrent imports of one package share a request. */
export function createPackageManifestStore(cdn: SupportedCDNS): PackageManifestStore {
  const manifestRequests = new Map<string, Promise<CdnPackageManifest>>();

  async function fetchPackageJson(packageName: string, version: string) {
    const url = buildCdnPackageUrl(cdn, `${packageName}@${version}/package.json`);

    const res = await fetchFromCdn(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch package.json for ${packageName}@${version}: ${res.status}`);
    }

    return (await res.json()) as CdnPackageManifest;
  }

  function get(packageName: string, version: string) {
    const cacheKey = `${packageName}@${version}`;
    let request = manifestRequests.get(cacheKey);
    if (!request) {
      request = fetchPackageJson(packageName, version);
      manifestRequests.set(cacheKey, request);
    }
    return request;
  }

  async function resolveExactVersion(packageName: string, version: string) {
    if (isExactNpmVersion(version)) return version;
    try {
      const manifest = await get(packageName, version);
      return typeof manifest.version === "string" && isExactNpmVersion(manifest.version)
        ? manifest.version
        : version;
    } catch {
      // The provider resolves the tag or range itself when it has no readable manifest.
      return version;
    }
  }

  return { get, resolveExactVersion, clear: () => manifestRequests.clear() };
}
