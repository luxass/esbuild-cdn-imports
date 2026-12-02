import { posix } from "node:path";

import { fetchFromCdn } from "./cdn-fetch";

const SCRIPT_FILE_EXTENSIONS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];
// ".map" is absent on purpose: core-js publishes modules such as "es.array.map".
const ASSET_FILE_EXTENSIONS = [
  ".json",
  ".css",
  ".wasm",
  ".node",
  ".txt",
  ".md",
  ".html",
  ".vue",
  ".svelte",
  ".astro",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
];
const REQUIRE_PROBE_EXTENSIONS = [".js", ".json", ".node", ".cjs"];
const IMPORT_PROBE_EXTENSIONS = [".js", ".mjs", ".json"];

/** Reads the entry file that a directory's own `package.json` names, if it has one. */
export type DirectoryEntryReader = (directory: URL) => Promise<URL | undefined>;

export interface PublishedFileProbe {
  /** Returns the URL of the published file for an import, or the given URL if no candidate exists. */
  findPublishedFile: (
    url: URL,
    commonJs: boolean,
    readDirectoryEntry?: DirectoryEntryReader,
  ) => Promise<string>;
  /** Forgets earlier answers, so that a rebuild sees files published since. */
  clear: () => void;
}

/** Tests for a published file that is not JavaScript or TypeScript, such as `style.css`. */
export function isPublishedAssetPath(pathname: string): boolean {
  return ASSET_FILE_EXTENSIONS.includes(posix.extname(pathname));
}

async function publishedFileExists(url: URL, pathname: string): Promise<string | undefined> {
  const candidate = new URL(url);
  candidate.pathname = pathname;
  try {
    // An overloaded CDN must not look like a missing file, or the wrong candidate wins.
    const response = await fetchFromCdn(candidate, { method: "HEAD" });
    if (response.ok) return candidate.href;
  } catch {
    // A missed probe does not prevent trying another candidate.
  }
  return undefined;
}

/** Creates the HEAD-probe cache that finds files whose import omits the extension or names a directory. */
export function createPublishedFileProbe(
  configuredExtensions: Iterable<string> = [],
): PublishedFileProbe {
  // Files with these extensions are requested as written. Anything else may be an extensionless
  // import (`./utils`), a directory (`./source`), or a dotted module name (`./util.inspect`).
  const requestedAsWritten = new Set([
    ...SCRIPT_FILE_EXTENSIONS,
    ...ASSET_FILE_EXTENSIONS,
    ...configuredExtensions,
  ]);
  const answers = new Map<string, Promise<string>>();

  async function probeCandidates(
    url: URL,
    commonJs: boolean,
    readDirectoryEntry: DirectoryEntryReader | undefined,
  ): Promise<string> {
    const extensions = commonJs ? REQUIRE_PROBE_EXTENSIONS : IMPORT_PROBE_EXTENSIONS;
    const base = url.pathname.replace(/\/$/u, "");
    // Node's order: the file, then the directory's package.json, then the directory's index.
    if (!url.pathname.endsWith("/")) {
      for (const extension of extensions) {
        const found = await publishedFileExists(url, base + extension);
        if (found) return found;
      }
    }
    if (readDirectoryEntry) {
      const directory = new URL(url);
      directory.pathname = `${base}/`;
      const entry = await readDirectoryEntry(directory).catch(() => undefined);
      if (entry) return findPublishedFile(entry, commonJs);
    }
    for (const extension of extensions) {
      const found = await publishedFileExists(url, `${base}/index${extension}`);
      if (found) return found;
    }
    return url.href;
  }

  function findPublishedFile(
    url: URL,
    commonJs: boolean,
    readDirectoryEntry?: DirectoryEntryReader,
  ): Promise<string> {
    if (requestedAsWritten.has(posix.extname(url.pathname))) return Promise.resolve(url.href);
    const key = [
      commonJs ? "require" : "import",
      readDirectoryEntry ? "package" : "file",
      url.href,
    ].join(" ");
    let answer = answers.get(key);
    if (!answer) {
      answer = probeCandidates(url, commonJs, readDirectoryEntry);
      answers.set(key, answer);
    }
    return answer;
  }

  return { findPublishedFile, clear: () => answers.clear() };
}
