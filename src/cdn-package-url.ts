import { normalize } from "node:path/posix";

import { normalizeCdnUrl } from "cdn-resolve";

import type { CdnName } from "./plugin-options";

/** Builds the absolute URL of a published file for an npm path such as `name@version/file`, slash-led or not. */
export function buildCdnPackageUrl(cdn: CdnName, path: string): string {
  // first normalize the path using posix style
  const normalized = normalize(path);

  // convert backslashes to forward slashes and remove duplicate slashes
  const normalizedPath = normalized.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");

  // ensure we have exactly one leading slash
  const withLeadingSlash = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;

  // A module ID is compared as a string, so "^" must be encoded the way a response URL is.
  return new URL(normalizeCdnUrl(cdn, withLeadingSlash)).href;
}
