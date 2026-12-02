const JSDELIVR_BUILD_FAILURE_BANNER =
  /^\/\*\*\r?\n \* Failed to bundle using [^:\r\n]+: ([^\r\n]+?)\.?\r?\n/u;

/**
 * Reads the reason from the stub that jsDelivr serves, with HTTP 200, when it cannot build `+esm`.
 * The stub throws at run time, so a build that includes it looks successful but is not usable.
 */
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
