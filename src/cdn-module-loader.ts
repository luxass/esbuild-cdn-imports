import { posix } from "node:path";

import type { Loader, OnLoadArgs, OnLoadResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { readJsdelivrBuildFailure } from "./jsdelivr-build-failure";

// https://esbuild.github.io/api/#resolve-extensions
const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".json"];

/** Downloads a `cdn-imports` module and picks its loader from the final response URL extension. */
export async function loadCdnModule(
  context: CdnImportsContext,
  args: OnLoadArgs,
): Promise<OnLoadResult> {
  const { resolvedOptions, debugLog } = context;

  debugLog("Loading:", args.path);

  const moduleData = args.pluginData as CdnModuleData | undefined;
  const requestUrl = new URL(args.path);

  debugLog("Load URL:", requestUrl.href);
  const res = await fetch(requestUrl).catch((error: unknown) => {
    throw new Error(`Failed to fetch CDN module ${requestUrl.href}`, { cause: error });
  });
  const responseUrl = res.url || requestUrl.href;

  if (!res.ok) {
    throw new Error(`failed to load ${responseUrl}: ${res.status}`);
  }

  let loader: Loader = resolvedOptions.defaultLoader;
  const ext = posix.extname(new URL(responseUrl).pathname);

  if (RESOLVE_EXTENSIONS.includes(ext)) {
    loader = ext.slice(1) as Loader;
  } else if (ext === ".mjs" || ext === ".cjs") {
    loader = "js";
  }

  debugLog("Loaded file:", { url: res.url, loader });

  const contents = new Uint8Array(await res.arrayBuffer());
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
      packageUrl: responseUrl,
      raw: moduleData?.raw,
      manifest: moduleData?.manifest,
      packageRootUrl: moduleData?.packageRootUrl,
    } satisfies CdnModuleData,
  };
}
