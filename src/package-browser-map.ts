import type { CdnPackageManifest } from "./package-entries";

/** A `browser` field entry: a file of the declaring package, another module, or `false` for none. */
export type BrowserReplacement = { file: string } | { module: string } | false;

function readBrowserMap(manifest: CdnPackageManifest): Record<string, unknown> | undefined {
  const { browser } = manifest;
  return typeof browser === "object" && browser !== null ? browser : undefined;
}

function readBrowserReplacement(
  map: Record<string, unknown>,
  key: string,
): BrowserReplacement | undefined {
  if (!Object.hasOwn(map, key)) return undefined;
  const replacement = map[key];
  if (replacement === false) return false;
  if (typeof replacement !== "string") return undefined;
  // "./shim.js" is a file of the declaring package; "shim-package" names another module.
  return /^\.{0,2}\//u.test(replacement)
    ? { file: replacement.replace(/^\.?\/+/u, "") }
    : { module: replacement };
}

/** Finds the `browser` replacement for a package file such as `./lib/node`, with or without its extension. */
export function findBrowserFileReplacement(
  manifest: CdnPackageManifest,
  packageFile: string,
): BrowserReplacement | undefined {
  const map = readBrowserMap(manifest);
  if (!map) return undefined;
  const base = packageFile.replace(/\/$/u, "");
  const candidates = [
    packageFile,
    `${base}.js`,
    `${base}.json`,
    `${base}/index.js`,
    `${base}/index.json`,
  ];
  for (const candidate of candidates) {
    // Published maps write the same file as "./lib/node.js" or "lib/node.js".
    const replacement =
      readBrowserReplacement(map, candidate) ?? readBrowserReplacement(map, candidate.slice(2));
    if (replacement !== undefined) return replacement;
  }
  return undefined;
}

/** Finds the `browser` replacement for a bare import such as `util` inside the declaring package. */
export function findBrowserModuleReplacement(
  manifest: CdnPackageManifest,
  specifier: string,
): BrowserReplacement | undefined {
  const map = readBrowserMap(manifest);
  return map ? readBrowserReplacement(map, specifier) : undefined;
}
