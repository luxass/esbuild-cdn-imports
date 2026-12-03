import { readPlainTextBuildFailureReason } from "../cdn-build-failure-reason";
import type { CdnBuildFailure, CdnBuildResponse } from "../cdn-provider";

/**
 * Reads why esm.sh could not make a build. It answers 500 with the build error as plain text,
 * and 404 with `could not resolve build entry`, as for a package whose entry is a JSON file. A
 * request with `?raw` is for a published file and names no build.
 */
export function readEsmShBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (responseUrl.searchParams.has("raw")) return undefined;
  if (status !== 500 && status !== 404) return undefined;
  return { reason: readPlainTextBuildFailureReason(contents) };
}
