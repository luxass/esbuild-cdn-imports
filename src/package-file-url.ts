import { shortenUrlForMessage } from "./message-text";
import { CdnImportsError, CdnRequestError } from "./plugin-error";
import type { RequestLimits } from "./request-limits";
import { describeLimitReached } from "./request-limits";

/** The package that a file path belongs to: its name for the error text, and its root URL, which ends in `/`. */
export interface PackageFileOwner {
  name: string;
  packageRootUrl: string;
}

/**
 * Joins a file path with the root URL of its package. The path is text from a `package.json`:
 * an `exports` or `imports` target, `main`, `module`, `browser`, or the entry of a nested
 * `package.json`. Throws a `CdnImportsError` when the result is not a URL below the root:
 * `../` leaves the package, and `//host/`, the same with backslashes, or a full URL leaves
 * the CDN. Node rejects such a target in `exports` and `imports` too. Throws a `CdnRequestError` for a path above
 * `limits.maxUrlLength`: a pattern in `exports` can make a path of a megabyte from a short
 * import, and the check here is in front of each step that would copy it.
 */
export function resolvePackageFileUrl(
  file: string,
  owner: PackageFileOwner,
  limits: RequestLimits,
  // The entry of a nested `package.json` starts at the directory of that file.
  base: string = owner.packageRootUrl,
): URL {
  const { name, packageRootUrl } = owner;
  if (packageRootUrl.length + file.length > limits.maxUrlLength) {
    throw new CdnRequestError(
      describeLimitReached(
        "maxUrlLength",
        limits,
        packageRootUrl + file,
        `the URL has ${packageRootUrl.length + file.length} characters`,
      ),
    );
  }
  const url = URL.canParse(file, base) ? new URL(file, base) : undefined;
  if (!url?.href.startsWith(packageRootUrl)) {
    throw new CdnImportsError(
      `Cannot resolve the file ${JSON.stringify(shortenUrlForMessage(file))} of ${name}: the package.json names a file outside the package. A file of this package is below ${packageRootUrl}.`,
    );
  }
  return url;
}
