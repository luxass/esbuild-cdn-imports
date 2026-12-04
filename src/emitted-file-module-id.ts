import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { selectModuleLoader } from "./module-loader-selection";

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
