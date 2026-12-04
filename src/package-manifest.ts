import type { CdnResponse, CdnFetcher } from "./cdn-fetch";
import { buildCdnPackageUrl } from "./cdn-provider";
import type { CdnPackageManifest } from "./package-entries";
import { readExactManifestVersion } from "./package-entries";
import { isExactNpmVersion } from "./package-versions";
import { CdnImportsError } from "./plugin-messages";
import type { CdnName } from "./plugin-options";

function describeJsonValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Reads the body of a successful `package.json` response. A CDN can answer with any bytes, and
 * `null`, an array, or a string is valid JSON too. Throws a `CdnImportsError` that names the
 * package and the URL when the body is not a JSON object, so that no later step reads a field
 * of something that is not a `package.json`. `packageId` is `name@version` as it was requested.
 */
export function readPackageManifestResponse(
  response: CdnResponse,
  packageId: string,
): CdnPackageManifest {
  let manifest: unknown;
  try {
    // A decoder removes a byte order mark and replaces bytes that are not UTF-8.
    manifest = JSON.parse(new TextDecoder().decode(response.contents));
  } catch {
    throw new CdnImportsError(
      `Cannot read the package.json of ${packageId}: ${response.url} does not hold JSON.`,
    );
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new CdnImportsError(
      `Cannot read the package.json of ${packageId}: ${response.url} holds ${describeJsonValue(manifest)}, not a JSON object.`,
    );
  }
  return manifest as CdnPackageManifest;
}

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

  const packageJsonUrl = (packageName: string, version: string) =>
    buildCdnPackageUrl(cdn, `${packageName}@${version}/package.json`);

  async function fetchPackageJson(packageName: string, version: string) {
    // The body of a failed request is not read: only its status is reported.
    const response = await fetcher.fetch(packageJsonUrl(packageName, version), {
      errorBody: false,
    });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch package.json for ${packageName}@${version}: ${response.status}`,
      );
    }
    return {
      response,
      manifest: readPackageManifestResponse(response, `${packageName}@${version}`),
    };
  }

  async function fetchAndKeepUnderExactVersion(packageName: string, version: string) {
    const { response, manifest } = await fetchPackageJson(packageName, version);
    // The manifest that answers a tag or range is the manifest of one exact version.
    const exactVersion = readExactManifestVersion(manifest);
    const exactKey = `${packageName}@${exactVersion}`;
    if (exactVersion !== undefined && !manifestRequests.has(exactKey)) {
      manifestRequests.set(exactKey, Promise.resolve(manifest));
    }
    // So that a later build, which a lockfile gives the exact version, needs no request for it.
    if (exactVersion !== undefined) {
      fetcher.keepResponseAs(packageJsonUrl(packageName, exactVersion), response);
    }
    return manifest;
  }

  function get(packageName: string, version: string) {
    const cacheKey = `${packageName}@${version}`;
    let request = manifestRequests.get(cacheKey);
    if (!request) {
      request = isExactNpmVersion(version)
        ? fetchPackageJson(packageName, version).then(({ manifest }) => manifest)
        : fetchAndKeepUnderExactVersion(packageName, version);
      manifestRequests.set(cacheKey, request);
    }
    return request;
  }

  return { get, clear: () => manifestRequests.clear() };
}
