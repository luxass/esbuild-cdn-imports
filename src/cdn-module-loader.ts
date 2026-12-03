import type { OnLoadArgs, OnLoadResult } from "esbuild";

import { fetchFromCdn } from "./cdn-fetch";
import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { selectModuleLoader } from "./module-loader-selection";
import type { FetchedCdnFile } from "./published-file-probe";

async function fetchCdnFile(requestUrl: URL): Promise<FetchedCdnFile> {
  const res = await fetchFromCdn(requestUrl).catch((error: unknown) => {
    throw new Error(`Failed to fetch CDN module ${requestUrl.href}`, { cause: error });
  });
  const responseUrl = res.url || requestUrl.href;

  if (!res.ok) {
    throw new Error(`failed to load ${responseUrl}: ${res.status}`);
  }

  return {
    responseUrl,
    contentType: res.headers.get("content-type"),
    contents: new Uint8Array(await res.arrayBuffer()),
  };
}

/** Downloads a `cdn-imports` module; relative imports in it resolve against the final response URL. */
export async function loadCdnModule(
  context: CdnImportsContext,
  args: OnLoadArgs,
): Promise<OnLoadResult> {
  const { resolvedOptions, build, debugLog, publishedFileProbe } = context;

  debugLog("Loading:", args.path);

  const moduleData = args.pluginData as CdnModuleData | undefined;
  const requestUrl = new URL(args.path);

  // A probe for an omitted extension has already downloaded the file that it found.
  const { responseUrl, contentType, contents } =
    publishedFileProbe.takeFetchedFile(requestUrl.href) ?? (await fetchCdnFile(requestUrl));

  const loader = selectModuleLoader(new URL(responseUrl), contentType, {
    configuredLoaders: build.initialOptions.loader,
    defaultLoader: resolvedOptions.defaultLoader,
  });

  debugLog("Loaded file:", { url: responseUrl, loader });

  const provider = findCdnProviderByUrl(new URL(responseUrl));
  const buildFailure = provider?.readBuildFailureWarning?.(new URL(responseUrl), contents);

  return {
    contents,
    loader,
    warnings: buildFailure === undefined ? undefined : [{ text: buildFailure }],
    pluginData: {
      responseUrl,
      manifest: moduleData?.manifest,
      packageRootUrl: moduleData?.packageRootUrl,
    } satisfies CdnModuleData,
  };
}
