import type { OnLoadArgs, OnLoadResult } from "esbuild";

import {
  loadPublishedFilesInPlaceOfBuild,
  warnBundledBuildFailureStub,
} from "./cdn-build-fallback";
import { fetchCdnModule } from "./cdn-fetch";
import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { createCdnModuleLoadResult } from "./module-loader-selection";
import { CdnImportsError } from "./plugin-messages";

/**
 * Downloads a `cdn-imports` module; relative imports in it resolve against the final response
 * URL. When the response says that the CDN could not make a build, and the `auto` mode chose
 * that build, the published files of the package are loaded in its place. A failed build that
 * a `cdn-build` mode or a URL asked for stays what it is: a load error, or jsDelivr's stub with
 * a warning. The result is an error when esbuild has no loader for the file.
 */
export async function loadCdnModule(
  context: CdnImportsContext,
  args: OnLoadArgs,
): Promise<OnLoadResult> {
  const { debugLog } = context;

  debugLog("Loading:", args.path);

  const moduleData = args.pluginData as CdnModuleData | undefined;
  // The module ID of a file that esbuild emits has no query; `requestUrl` is the URL to request.
  const requestUrl = new URL(moduleData?.requestUrl ?? args.path);

  // The body is read whatever the status: a CDN writes the reason of a failed build there. A
  // search for an omitted extension that found this file has made the request already.
  const response = await fetchCdnModule(context.cdnFetcher, requestUrl);
  const responseUrl = new URL(response.url);
  const provider = findCdnProviderByUrl(responseUrl);
  const failure = provider?.readBuildFailure({
    responseUrl,
    status: response.status,
    contents: response.contents,
  });

  if (provider && failure && moduleData?.publishedFallback) {
    return loadPublishedFilesInPlaceOfBuild(
      context,
      { provider, moduleId: args.path, responseUrl, status: response.status, failure },
      moduleData.publishedFallback,
      args.with,
    );
  }

  if (!response.ok) {
    throw new CdnImportsError(`failed to load ${response.url}: ${response.status}`);
  }

  const result = createCdnModuleLoadResult(context, response, moduleData, args.with);
  if (!provider || !failure) return result;
  // jsDelivr answered with status 200 and a stub in place of the build.
  return {
    ...result,
    warnings: [{ text: warnBundledBuildFailureStub(provider, responseUrl, failure) }],
  };
}
