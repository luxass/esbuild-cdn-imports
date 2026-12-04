import { posix } from "node:path";

import type { Loader } from "esbuild";

import { isPublishedAssetPath } from "./published-file-probe";

// https://esbuild.github.io/content-types/ lists the loaders esbuild enables by file extension.
const ESBUILD_DEFAULT_LOADERS: Record<string, Loader> = {
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "jsx",
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".json": "json",
  ".css": "css",
  ".module.css": "local-css",
  ".txt": "text",
};

const JAVASCRIPT_MEDIA_TYPES = new Set([
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "text/javascript",
  "text/ecmascript",
]);

// A response of one of these types is no script, whatever its URL is.
const BINARY_MEDIA_TYPE = /^(?:image|font|audio|video)\/|^application\/(?:wasm|octet-stream)$/u;

// The extension of a file type: letters and digits with at least one letter. The last part of
// "react@19.1.0" is a version, and that of "normalize.css@8.0.1" is too.
const FILE_TYPE_EXTENSION = /^\.(?=\d*[a-z])[a-z\d]+$/iu;

export interface ModuleLoaderSettings {
  /** esbuild's `loader` option; it overrides the defaults for an extension. */
  configuredLoaders?: Record<string, Loader>;
  /** The plugin's `defaultLoader` option, only when the user set it. */
  defaultLoader?: Loader;
  /** The `type` attribute of the import, as in `with { type: "json" }`. */
  importType?: string;
}

/** Lists the extensions of a file name from the longest to the shortest: `.module.css`, then `.css`. */
function* listFileExtensions(pathname: string): Generator<string> {
  const fileName = posix.basename(pathname);
  for (let dot = fileName.indexOf("."); dot !== -1; dot = fileName.indexOf(".", dot + 1)) {
    yield fileName.slice(dot);
  }
}

/** Reads the extension of a URL path when it names a file type, such as `.woff2`; a version or a path with no dot has none. */
export function readFileTypeExtension(pathname: string): string | undefined {
  const extension = posix.extname(pathname);
  return FILE_TYPE_EXTENSION.test(extension) ? extension : undefined;
}

/**
 * Chooses the esbuild loader for a fetched module from its final URL, then the response content
 * type. `undefined` means that esbuild has no loader for the file: its URL has the extension of
 * a file type that is no script, such as `.woff2`, `.png`, or `.wasm`, or its content type is
 * that of an image, a font, or other binary data, and neither esbuild's `loader` option nor
 * the plugin's `defaultLoader` option gives it a loader. esbuild reports a missing loader for
 * such a file on disk. A URL with no extension, or with one that names no known file type, as
 * the module `util.inspect` has, is JavaScript unless its content type is JSON or CSS.
 */
export function selectModuleLoader(
  responseUrl: URL,
  contentType: string | null,
  settings: ModuleLoaderSettings,
): Loader | undefined {
  // esbuild leaves the meaning of an import attribute to the plugin that loads the module.
  if (settings.importType === "json") return "json";

  // The query is not part of the file name, and jsDelivr's "/+esm" suffix has no extension.
  // Like esbuild, the longest extension that has a loader wins: ".module.css" before ".css".
  const { pathname } = responseUrl;
  for (const extension of listFileExtensions(pathname)) {
    const loader = settings.configuredLoaders?.[extension] ?? ESBUILD_DEFAULT_LOADERS[extension];
    if (loader) return loader;
  }
  if (settings.defaultLoader) return settings.defaultLoader;
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
  if (mediaType === "text/css") return "css";
  if (JAVASCRIPT_MEDIA_TYPES.has(mediaType)) return "js";
  // A font or an image is no JavaScript, and its bytes would give a syntax error.
  const namesFileType = readFileTypeExtension(pathname) !== undefined;
  if (namesFileType && (isPublishedAssetPath(pathname) || BINARY_MEDIA_TYPE.test(mediaType))) {
    return undefined;
  }
  return "js";
}
