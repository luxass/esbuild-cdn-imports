import { readPlainTextBuildFailureReason } from "../cdn-build-failure-reason";
import type { CdnBuildFailure, CdnBuildResponse } from "../cdn-provider";
import { UNPKG_ESM_HOST } from "./unpkg-esm-package-url";

// The body of a 500 from esm.unpkg.com. It names no cause.
const UNPKG_ESM_OPAQUE_ERROR = "Internal Server Error";

// A 404 is JSON: {"error":{"code":"BUILD_FAILED","message":"Build input not found: …"}}.
function readUnpkgEsmErrorMessage(contents: Uint8Array): string | undefined {
  try {
    const body = JSON.parse(new TextDecoder().decode(contents)) as {
      error?: { message?: unknown };
    };
    const message = body.error?.message;
    return typeof message === "string" && message !== "" ? message.replace(/\.$/u, "") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads why esm.unpkg.com could not make a build. It answers 500 with no cause, and 404 with a
 * JSON body whose `error.message` names the missing build input. A URL on unpkg.com, and one
 * with `?raw`, names a published file and no build.
 */
export function readUnpkgEsmBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (responseUrl.hostname !== UNPKG_ESM_HOST || responseUrl.searchParams.has("raw")) {
    return undefined;
  }
  if (status !== 500 && status !== 404) return undefined;
  const reason = readUnpkgEsmErrorMessage(contents) ?? readPlainTextBuildFailureReason(contents);
  return { reason: reason === UNPKG_ESM_OPAQUE_ERROR ? undefined : reason };
}
