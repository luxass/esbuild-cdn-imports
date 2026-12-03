const MAX_REASON_LENGTH = 300;

/**
 * Reads the reason that a CDN wrote as plain text into the body of a failed build response, such
 * as esm.sh's `could not resolve build entry`: the first line, without a final period, and at
 * most 300 characters. `undefined` for an empty body and for an HTML error page.
 */
export function readPlainTextBuildFailureReason(contents: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(contents.subarray(0, 4 * MAX_REASON_LENGTH)).trim();
  const [firstLine = ""] = text.split(/\r?\n/u, 1);
  const reason = firstLine.trim().replace(/\.$/u, "");
  if (reason === "" || reason.startsWith("<")) return undefined;
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason;
}
