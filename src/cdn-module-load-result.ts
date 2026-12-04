import type { OnLoadResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { selectModuleLoader } from "./module-loader-selection";
import type { FetchedCdnFile } from "./published-file-probe";

/**
 * Turns a downloaded file into what the loader hands esbuild: the contents, the loader that the
 * final response URL selects, and the `pluginData` for the imports of the module. `owner` is
 * the published package that the file belongs to, when the resolve step knew it.
 */
export function createCdnModuleLoadResult(
  context: CdnImportsContext,
  file: FetchedCdnFile,
  owner: Pick<CdnModuleData, "manifest" | "packageRootUrl"> | undefined,
): OnLoadResult {
  const { resolvedOptions, build, debugLog } = context;
  const loader = selectModuleLoader(new URL(file.responseUrl), file.contentType, {
    configuredLoaders: build.initialOptions.loader,
    defaultLoader: resolvedOptions.defaultLoader,
  });

  debugLog("Loaded file:", { url: file.responseUrl, loader });

  return {
    contents: file.contents,
    loader,
    pluginData: {
      responseUrl: file.responseUrl,
      manifest: owner?.manifest,
      packageRootUrl: owner?.packageRootUrl,
    } satisfies CdnModuleData,
  };
}
