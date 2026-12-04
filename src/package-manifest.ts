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
/**
 * Fetches and reads the `package.json` of `name@version`, where `version` is an exact version, a
 * tag, or a range. Rejects when the CDN does not answer with a successful response, with a
 * `CdnImportsError` when the answer is not a JSON object, and with a `CdnRequestError` when the
 * `network` or `limits` option stops the request. The fetcher answers each URL once in a build.
 * The answer to a tag or range is also kept as the `package.json` of the exact version that it
 * names, so that a later request for that version costs nothing.
 */
export async function fetchPackageManifest(
  fetcher: CdnFetcher,
  cdn: CdnName,
  packageName: string,
  version: string,
): Promise<CdnPackageManifest> {
  const packageJsonUrl = (exact: string) =>
    buildCdnPackageUrl(cdn, `${packageName}@${exact}/package.json`);
  // The body of a failed request is not read: only its status is reported.
  const response = await fetcher.fetch(packageJsonUrl(version), { errorBody: false });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch package.json for ${packageName}@${version}: ${response.status}`,
    );
  }
  const manifest = readPackageManifestResponse(response, `${packageName}@${version}`);
  const exactVersion = isExactNpmVersion(version) ? undefined : readExactManifestVersion(manifest);
  if (exactVersion !== undefined) fetcher.keepResponseAs(packageJsonUrl(exactVersion), response);
  return manifest;
}
