import { posix } from "node:path";

import type { CdnFetcher } from "./cdn-fetch";
import { rethrowCdnImportsError } from "./plugin-messages";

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
// An import from JavaScript of a name with one of these extensions may mean a script file with
// a dotted name: `./env.node` is `env.node.js` in Node.js when no `env.node` exists. A CDN
// package cannot hold a `.node` addon that a bundle can use, so the name is tried as written
// and then with the script extensions. Other asset extensions name their file exactly: a
// plugin for `.vue` or `.svelte` may load such a file itself, and must see no request first.
const DOTTED_NAME_EXTENSIONS = new Set([".node"]);
const IMPORT_PROBE_EXTENSIONS = [".js", ".mjs", ".json"];
// TypeScript source imports "./impl" and means "./impl.ts". These come first for an import in a
// TypeScript module, as in TypeScript itself.
const TYPESCRIPT_PROBE_EXTENSIONS = [".ts", ".tsx"];
const TYPESCRIPT_FILE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];
// TypeScript source for ES modules imports "./impl.js" and means "./impl.ts". TypeScript and
// esbuild try these files when the file as written does not exist.
const TYPESCRIPT_SOURCE_OF_OUTPUT: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Reads the entry file that a directory's own `package.json` names, if it has one. */
export type DirectoryEntryReader = (directory: URL) => Promise<URL | undefined>;

/** What the probe must know about an import to select the candidates for its file. */
export interface PublishedFileImport {
  /** Whether the import is a `require()`, which has its own extensions. */
  commonJs: boolean;
  /**
   * Whether the import is an `import` or `require()` in JavaScript, not an `@import` or
   * `url()` in a stylesheet. Only such an import can mean `env.node.js` by `./env.node`: the
   * name is then requested as written first, and then with each script extension added. A
   * stylesheet names its file exactly.
   */
  scriptImport?: boolean;
  /**
   * Whether the importing module is TypeScript. Then `.ts` and `.tsx` come before the JavaScript
   * extensions, and an import of `./impl.js` finds `./impl.ts` when `impl.js` does not exist.
   * An import in a JavaScript module has neither rule, so it costs no request more.
   */
  typeScriptImporter?: boolean;
  /** Reads the entry of a directory with its own `package.json`; only for a subpath import. */
  readDirectoryEntry?: DirectoryEntryReader;
}

export interface PublishedFileProbe {
  /** Returns the URL of the published file for an import, or the given URL if no candidate exists. */
  findPublishedFile: (url: URL, fileImport: PublishedFileImport) => Promise<string>;
  /** Requests a URL as written and returns it when the file exists; `undefined` for a missing file. */
  findExistingFile: (url: URL) => Promise<string | undefined>;
  /** Forgets which candidate each import found, so that a rebuild searches again. */
  clear: () => void;
}

/** Tests for the URL of a TypeScript module, by the extension of its path: `.ts`, `.tsx`, `.mts`, or `.cts`. */
export function isTypeScriptModuleUrl(url: string | undefined): boolean {
  if (!url || !URL.canParse(url)) return false;
  return TYPESCRIPT_FILE_EXTENSIONS.includes(posix.extname(new URL(url).pathname));
}

/** Tests for a published file that is not JavaScript or TypeScript, such as `style.css`. */
export function isPublishedAssetPath(pathname: string): boolean {
  return ASSET_FILE_EXTENSIONS.includes(posix.extname(pathname));
}

/**
 * Creates the per-build probe that finds files whose import omits the extension or names a
 * directory. A candidate is requested with GET, not HEAD: the file that exists is the one that
 * esbuild loads next, and the fetcher gives the loader the same answer without a second request.
 */
export function createPublishedFileProbe(
  configuredExtensions: Iterable<string>,
  fetcher: CdnFetcher,
): PublishedFileProbe {
  // Files with these extensions are requested as written. Anything else may be an extensionless
  // import (`./utils`), a directory (`./source`), or a dotted module name (`./util.inspect`).
  const requestedAsWritten = new Set([
    ...SCRIPT_FILE_EXTENSIONS,
    ...ASSET_FILE_EXTENSIONS,
    ...configuredExtensions,
  ]);
  // By import kind and URL: the file that the search found.
  const answers = new Map<string, Promise<string>>();

  async function findCandidate(url: URL, pathname: string): Promise<string | undefined> {
    const candidate = new URL(url);
    candidate.pathname = pathname;
    try {
      // The fetcher retries an overloaded CDN, which must not look like a missing file.
      const response = await fetcher.fetch(candidate, { errorBody: false });
      return response.ok ? candidate.href : undefined;
    } catch (error) {
      // A request that the `network` or `limits` option stopped is not a missing file.
      rethrowCdnImportsError(error);
      // A missed probe does not prevent trying another candidate.
      return undefined;
    }
  }

  /** Looks for a path whose extension is no script extension: the file as written, then the same name with an extension added. */
  async function probeDottedName(url: URL, commonJs: boolean): Promise<string> {
    const extensions = commonJs ? REQUIRE_PROBE_EXTENSIONS : IMPORT_PROBE_EXTENSIONS;
    for (const extension of ["", ...extensions]) {
      const found = await findCandidate(url, url.pathname + extension);
      if (found) return found;
    }
    // The loader reports the missing file by the name that the import has.
    return url.href;
  }

  async function probeCandidates(url: URL, fileImport: PublishedFileImport): Promise<string> {
    const { commonJs, typeScriptImporter, readDirectoryEntry } = fileImport;
    const scriptExtensions = commonJs ? REQUIRE_PROBE_EXTENSIONS : IMPORT_PROBE_EXTENSIONS;
    const extensions = typeScriptImporter
      ? [...TYPESCRIPT_PROBE_EXTENSIONS, ...scriptExtensions]
      : scriptExtensions;
    const base = url.pathname.replace(/\/$/u, "");
    // Node's order: the file, then the directory's package.json, then the directory's index.
    if (!url.pathname.endsWith("/")) {
      for (const extension of extensions) {
        const found = await findCandidate(url, base + extension);
        if (found) return found;
      }
    }
    if (readDirectoryEntry) {
      const directory = new URL(url);
      directory.pathname = `${base}/`;
      const entry = await readDirectoryEntry(directory).catch((error: unknown) => {
        rethrowCdnImportsError(error);
        return undefined;
      });
      if (entry) return findPublishedFile(entry, { commonJs, typeScriptImporter });
    }
    for (const extension of extensions) {
      const found = await findCandidate(url, `${base}/index${extension}`);
      if (found) return found;
    }
    return url.href;
  }

  /** Finds the TypeScript file behind an import of its output name, such as `impl.ts` for `./impl.js`. */
  async function probeTypeScriptSource(url: URL, sourceExtensions: string[]): Promise<string> {
    // The file as written wins when it exists.
    if (await findCandidate(url, url.pathname)) return url.href;
    const stem = url.pathname.slice(0, -posix.extname(url.pathname).length);
    for (const extension of sourceExtensions) {
      const found = await findCandidate(url, stem + extension);
      if (found) return found;
    }
    // The loader reports the missing file by the name that the import has.
    return url.href;
  }

  function findPublishedFile(url: URL, fileImport: PublishedFileImport): Promise<string> {
    const extension = posix.extname(url.pathname);
    const sourceExtensions = fileImport.typeScriptImporter
      ? TYPESCRIPT_SOURCE_OF_OUTPUT[extension]
      : undefined;
    const dottedName =
      fileImport.scriptImport === true &&
      DOTTED_NAME_EXTENSIONS.has(extension) &&
      sourceExtensions === undefined;
    if (requestedAsWritten.has(extension) && !sourceExtensions && !dottedName) {
      return Promise.resolve(url.href);
    }
    const key = [
      fileImport.commonJs ? "require" : "import",
      fileImport.typeScriptImporter ? "typescript" : "javascript",
      fileImport.readDirectoryEntry ? "package" : "file",
      url.href,
    ].join(" ");
    let answer = answers.get(key);
    if (!answer) {
      if (sourceExtensions) answer = probeTypeScriptSource(url, sourceExtensions);
      else if (dottedName) answer = probeDottedName(url, fileImport.commonJs);
      else answer = probeCandidates(url, fileImport);
      answers.set(key, answer);
    }
    return answer;
  }

  return {
    findPublishedFile,
    findExistingFile: (url) => findCandidate(url, url.pathname),
    clear: () => answers.clear(),
  };
}
