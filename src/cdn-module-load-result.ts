import type { OnLoadResult } from "esbuild";

import type { CdnResponse } from "./cdn-fetch";
import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { readFileTypeExtension, selectModuleLoader } from "./module-loader-selection";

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
