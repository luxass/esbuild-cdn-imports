const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u;
const JSDELIVR_BANNER =
  /^\/\*\*\r?\n \* Bundled by jsDelivr using [^\r\n]+\r?\n \* Original file: (\/npm\/[^\r\n]+)\r?\n/u;

/** Checks whether a pinned browser entry is eligible for a jsDelivr package-root alias. */
export function canShareJsdelivrRoot(version: string, entry: string, module: string | undefined) {
  // Avoid a root request for moving versions or when exports selected a different entry.
  return (
    EXACT_NPM_VERSION.test(version) &&
    typeof module === "string" &&
    entry === `/${module.replace(/^\.?\/+/, "")}`
  );
}

/** Reads a pinned root transform only if jsDelivr identifies the exact selected source file. */
export async function fetchVerifiedJsdelivrRoot(rootUrl: string, entryUrl: URL) {
  try {
    const response = await fetch(rootUrl, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok || response.url !== rootUrl) return undefined;
    const contents = new Uint8Array(await response.arrayBuffer());
    const banner = new TextDecoder().decode(contents.subarray(0, 2048));
    if (JSDELIVR_BANNER.exec(banner)?.[1] === entryUrl.pathname) return contents;
  } catch {
    // The usual file-specific transform still works if jsDelivr gives us no proof.
  }
  return undefined;
}
