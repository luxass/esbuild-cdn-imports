import { posix } from "node:path";

import type { CdnImportsContext, CdnModuleData } from "#core/context";
import type { CdnResponse } from "#core/network/fetch";
import { isPublishedAssetPath } from "#core/resolve/file-probe";
import type { Loader, OnLoadResult, OnResolveArgs, OnResolveResult } from "esbuild";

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

interface ModuleLoaderSettings {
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
function readFileTypeExtension(pathname: string): string | undefined {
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
  // esbuild loads a file on disk with these attributes as a string and as a Uint8Array.
  if (settings.importType === "text") return "text";
  if (settings.importType === "bytes") return "binary";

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

/** Writes the error for a downloaded file that esbuild has no loader for, such as a font with no entry in the `loader` option. */
function describeMissingLoader(responseUrl: URL): string {
  const extension = readFileTypeExtension(responseUrl.pathname) ?? "";
  return `No loader is configured for "${extension}" files: ${responseUrl.href}. Set a loader for the extension in esbuild's "loader" option, such as loader: { "${extension}": "file" }, or set the plugin's "defaultLoader" option.`;
}

/**
 * Turns a downloaded file into what the loader hands esbuild: the contents, the loader that the
 * final response URL selects, and the `pluginData` for the imports of the module. `owner` is
 * the published package that the file belongs to, when the resolve step knew it.
 * `importAttributes` are the attributes of the import, as in `with { type: "json" }`. The
 * result is an error when esbuild has no loader for the file.
 */
export function createCdnModuleLoadResult(
  context: CdnImportsContext,
  file: Pick<CdnResponse, "url" | "contentType" | "contents">,
  owner: Pick<CdnModuleData, "manifest" | "packageRootUrl"> | undefined,
  importAttributes: Record<string, string> = {},
): OnLoadResult {
  const { resolvedOptions, build, debugLog } = context;
  const responseUrl = new URL(file.url);
  const loader = selectModuleLoader(responseUrl, file.contentType, {
    configuredLoaders: build.initialOptions.loader,
    defaultLoader: resolvedOptions.defaultLoader,
    importType: importAttributes.type,
  });

  debugLog("Loaded file:", { url: file.url, loader });

  if (loader === undefined) return { errors: [{ text: describeMissingLoader(responseUrl) }] };

  return {
    contents: file.contents,
    loader,
    pluginData: {
      responseUrl: file.url,
      manifest: owner?.manifest,
      packageRootUrl: owner?.packageRootUrl,
    } satisfies CdnModuleData,
  };
}

// The loaders for which esbuild reads the extension of the module ID: for the name of the file
// that it emits, and for the type of a data URL.
const LOADERS_THAT_READ_THE_MODULE_ID = new Set(["file", "copy", "dataurl"]);

/**
 * Gives a module that esbuild emits as a file, or inlines as a data URL, a module ID without
 * query and fragment.
 *
 * esbuild takes the extension from the text of the module ID after the last dot. The ID of
 * `pkg/logo.svg` on esm.sh ends with `?raw=true` or `?target=es2022`. With that ID esbuild
 * would name the emitted file `logo-<hash>.svg?raw=true`, and it would not know that a data
 * URL holds an SVG.
 *
 * The query and fragment that the import itself has, as in `url(./a.woff2?v=3#iefix)`, go into
 * `suffix`. esbuild writes a suffix after the path of the emitted file, as it does for a file
 * on disk: `a-<hash>.woff2` is the file, and `./a-<hash>.woff2?v=3#iefix` is in the CSS. The
 * loader gets the URL to request as `requestUrl`, without the fragment, which no server gets.
 *
 * The loader of a module is known here only from its URL. A URL with no extension that gets
 * such a loader from the plugin's `defaultLoader` option is covered. Every other module keeps
 * its URL as its ID.
 */
export function resolveEmittedFileUnderPlainName<Result extends OnResolveResult | null | undefined>(
  context: CdnImportsContext,
  args: Pick<OnResolveArgs, "path">,
  result: Result,
): Result | OnResolveResult {
  if (result?.namespace !== "cdn-imports" || !result.path || result.external) return result;
  const url = new URL(result.path);
  if (!url.search && !url.hash) return result;
  const loader = selectModuleLoader(url, null, {
    configuredLoaders: context.build.initialOptions.loader,
    defaultLoader: context.resolvedOptions.defaultLoader,
  });
  if (loader === undefined || !LOADERS_THAT_READ_THE_MODULE_ID.has(loader)) return result;

  const requestUrl = new URL(url);
  requestUrl.hash = "";
  url.search = "";
  url.hash = "";
  return {
    ...result,
    path: url.href,
    suffix: /[?#].*$/u.exec(args.path)?.[0] ?? "",
    pluginData: {
      ...(result.pluginData as CdnModuleData | undefined),
      requestUrl: requestUrl.href,
    } satisfies CdnModuleData,
  };
}
