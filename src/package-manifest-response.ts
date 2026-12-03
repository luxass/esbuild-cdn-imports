import type { CdnResponse } from "./cdn-fetch";
import type { CdnPackageManifest } from "./package-entries";
import { CdnImportsError } from "./plugin-error";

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
