import { posix } from "node:path";

import type { Loader, OnLoadArgs, OnLoadResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";

// https://esbuild.github.io/api/#resolve-extensions
const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".json"];

/** Downloads a `cdn-imports` module and picks its loader from the final response URL extension. */
export async function loadCdnModule(
  context: CdnImportsContext,
  args: OnLoadArgs,
): Promise<OnLoadResult> {
  const { resolvedOptions, debugLog, jsdelivrRootTransforms } = context;

  debugLog("Loading:", args.path);

  const moduleData = args.pluginData as CdnModuleData | undefined;
  const hasJsdelivrEsm = moduleData?.jsdelivrEsm;

  const requestUrl = new URL(args.path);
  if (
    resolvedOptions.useJsdelivrEsm &&
    resolvedOptions.cdn === "jsdelivr" &&
    hasJsdelivrEsm &&
    !requestUrl.pathname.endsWith("/+esm")
  ) {
    requestUrl.pathname = requestUrl.pathname.replace(/\/$/u, "") + "/+esm";
  }

  // Reuse the root response already checked during resolution, rather than fetching it twice.
  const verifiedRoot = await jsdelivrRootTransforms.get(requestUrl.href);
  if (verifiedRoot) {
    return {
      contents: verifiedRoot,
      loader: resolvedOptions.defaultLoader,
      pluginData: { packageUrl: requestUrl.href } satisfies CdnModuleData,
    };
  }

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

  return {
    contents: new Uint8Array(await res.arrayBuffer()),
    loader,
    pluginData: {
      packageUrl: responseUrl,
      raw: moduleData?.raw,
      manifest:
        moduleData?.raw || (!hasJsdelivrEsm && resolvedOptions.cdn !== "esm")
          ? moduleData?.manifest
          : undefined,
    } satisfies CdnModuleData,
  };
}
