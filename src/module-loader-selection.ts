import { posix } from "node:path";

import type { Loader } from "esbuild";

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
  ".txt": "text",
};

export interface ModuleLoaderSettings {
  /** esbuild's `loader` option; it overrides the defaults for an extension. */
  configuredLoaders?: Record<string, Loader>;
  /** The plugin's `defaultLoader` option, only when the user set it. */
  defaultLoader?: Loader;
}

/** Chooses the esbuild loader for a fetched module from its final URL, then the response content type. */
export function selectModuleLoader(
  responseUrl: URL,
  contentType: string | null,
  settings: ModuleLoaderSettings,
): Loader {
  // The query is not part of the file name, and jsDelivr's "/+esm" suffix has no extension.
  const extension = posix.extname(responseUrl.pathname);
  const loader = settings.configuredLoaders?.[extension] ?? ESBUILD_DEFAULT_LOADERS[extension];
  if (loader) return loader;
  if (settings.defaultLoader) return settings.defaultLoader;
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
  if (mediaType === "text/css") return "css";
  return "js";
}
