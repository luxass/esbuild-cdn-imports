import { readPlainTextBuildFailureReason } from "../cdn-build-failure-reason";
import type { CdnBuildFailure, CdnBuildResponse } from "../cdn-provider";

const JSDELIVR_BUILD_FAILURE_BANNER =
  /^\/\*\*\r?\n \* Failed to bundle using [^:\r\n]+: ([^\r\n]+?)\.?\r?\n/u;

// 500 is "Failed to bundle <name>@<version> as ESM.", for a syntax error among others. 404 is
// "Couldn't find the requested file.", for a path that jsDelivr has no build for. 403 is
// "Package size exceeded the configured limit of 150 MB."
const JSDELIVR_FAILED_BUILD_STATUS = new Set([500, 404, 403]);

/**
 * Reads why jsDelivr could not build a `/+esm` URL. It answers in two ways: with status 500,
 * 404, or 403 and the reason as plain text, or with status 200 and a stub that throws when the
 * bundle runs, whose banner holds the reason. A URL without `/+esm` names a published file.
 */
export function readJsdelivrBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (!responseUrl.pathname.endsWith("/+esm")) return undefined;
  if (JSDELIVR_FAILED_BUILD_STATUS.has(status)) {
    return { reason: readPlainTextBuildFailureReason(contents) };
  }
  const banner = new TextDecoder().decode(contents.subarray(0, 1024));
  const reason = JSDELIVR_BUILD_FAILURE_BANNER.exec(banner)?.[1];
  return reason === undefined ? undefined : { reason };
}
