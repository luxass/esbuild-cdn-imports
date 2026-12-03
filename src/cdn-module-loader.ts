import type { OnLoadArgs, OnLoadResult } from "esbuild";

import { fetchFromCdn } from "./cdn-fetch";
import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { readJsdelivrBuildFailure } from "./jsdelivr-build-failure";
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

  const buildFailure = readJsdelivrBuildFailure(new URL(responseUrl), contents);

  return {
    contents,
    loader,
    // The stub throws when the bundle runs, so a build that succeeds must still say so.
    warnings: buildFailure
      ? [
          {
            text: `jsDelivr could not build ${responseUrl} as an ES module: ${buildFailure}. The bundle contains jsDelivr's error stub. Set "useJsdelivrEsm: false" or use another CDN for this package.`,
          },
        ]
      : undefined,
    pluginData: {
      responseUrl,
      manifest: moduleData?.manifest,
      packageRootUrl: moduleData?.packageRootUrl,
    } satisfies CdnModuleData,
  };
}
