const JSDELIVR_BUILD_FAILURE_BANNER =
  /^\/\*\*\r?\n \* Failed to bundle using [^:\r\n]+: ([^\r\n]+?)\.?\r?\n/u;

/** Reads jsDelivr's reason from the throwing stub it serves, with HTTP 200, when it cannot build `+esm`. */
export function readJsdelivrBuildFailure(
  responseUrl: URL,
  contents: Uint8Array,
): string | undefined {
  if (responseUrl.hostname !== "cdn.jsdelivr.net" || !responseUrl.pathname.endsWith("/+esm")) {
    return undefined;
  }
  const banner = new TextDecoder().decode(contents.subarray(0, 1024));
  return JSDELIVR_BUILD_FAILURE_BANNER.exec(banner)?.[1];
}
