import { normalize } from "node:path/posix";

import type { SupportedCDNS } from "cdn-resolve";
import { normalizeCdnUrl } from "cdn-resolve";

const NPM_PATH_RE = /^\/npm\//;

/** Normalizes jsdelivr paths that might include the `/npm/` prefix; removes only a leading one. */
export function stripJsdelivrNpmPrefix(pathname: string): string {
  return pathname.replace(NPM_PATH_RE, "/");
}

/** Builds the absolute CDN URL for an npm path such as `name@version/file`, slash-led or not. */
export function buildCdnPackageUrl(cdn: SupportedCDNS, path: string): string {
  // first normalize the path using posix style
  const normalized = normalize(path);

  // convert backslashes to forward slashes and remove duplicate slashes
  const normalizedPath = normalized.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");

  // ensure we have exactly one leading slash
  const withLeadingSlash = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;

  // A module ID is compared as a string, so "^" must be encoded the way a response URL is.
  return new URL(normalizeCdnUrl(cdn, withLeadingSlash)).href;
}
