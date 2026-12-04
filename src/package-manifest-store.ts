import type { CdnFetcher } from "./cdn-fetch";
import { buildCdnPackageUrl } from "./cdn-package-url";
import type { CdnPackageManifest } from "./package-entries";
import { readExactManifestVersion } from "./package-entries";
import { readPackageManifestResponse } from "./package-manifest-response";
import { isExactNpmVersion } from "./package-versions";
import type { CdnName } from "./plugin-options";

/** Fetches `package.json` files from one CDN and keeps each answer, including a failure, for one build. */
export interface PackageManifestStore {
  /**
   * Rejects when the CDN does not answer with a successful `package.json` response, with a
   * `CdnImportsError` when the answer is not a JSON object, and with a `CdnRequestError` when
   * the `network` or `limits` option stops the request. The answer
   * to a tag or range is also kept under the exact version that it names, so that a later
   * request for that version costs nothing.
   */
  get(packageName: string, version: string): Promise<CdnPackageManifest>;
  /** Forgets every answer, so that a rebuild sees what a tag or range resolves to now. */
  clear(): void;
}

/** Creates an empty `package.json` cache; concurrent imports of one package share a request. */
export function createPackageManifestStore(
  cdn: CdnName,
  fetcher: CdnFetcher,
): PackageManifestStore {
  const manifestRequests = new Map<string, Promise<CdnPackageManifest>>();

  async function fetchPackageJson(packageName: string, version: string) {
    const url = buildCdnPackageUrl(cdn, `${packageName}@${version}/package.json`);

    // The body of a failed request is not read: only its status is reported.
    const res = await fetcher.fetch(url, { errorBody: false });
    if (!res.ok) {
      throw new Error(`Failed to fetch package.json for ${packageName}@${version}: ${res.status}`);
    }

    return readPackageManifestResponse(res, `${packageName}@${version}`);
  }

  async function fetchAndKeepUnderExactVersion(packageName: string, version: string) {
    const manifest = await fetchPackageJson(packageName, version);
    // The manifest that answers a tag or range is the manifest of one exact version.
    const exactVersion = readExactManifestVersion(manifest);
    const exactKey = `${packageName}@${exactVersion}`;
    if (exactVersion !== undefined && !manifestRequests.has(exactKey)) {
      manifestRequests.set(exactKey, Promise.resolve(manifest));
    }
    return manifest;
  }

  function get(packageName: string, version: string) {
    const cacheKey = `${packageName}@${version}`;
    let request = manifestRequests.get(cacheKey);
    if (!request) {
      request = isExactNpmVersion(version)
        ? fetchPackageJson(packageName, version)
        : fetchAndKeepUnderExactVersion(packageName, version);
      manifestRequests.set(cacheKey, request);
    }
    return request;
  }

  return { get, clear: () => manifestRequests.clear() };
}
