import type { parsePackage } from "cdn-resolve";
import type { OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import type { CdnPackageManifest } from "./package-entries";
import { isExactNpmVersion } from "./package-versions";

/** Resolves a raw `cdnOptions` request: the provider selects the published file, and the manifest gives the exact version. */
export async function resolveProviderSelectedFile(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
  buildRequestUrl: (version: string) => URL,
): Promise<OnResolveResult> {
  const { debugLog, packageManifestStore } = context;

  // The manifest gives the exact version, so that two ranges share one module, and the
  // dependency ranges of the files that the provider serves.
  let manifest: CdnPackageManifest | undefined;
  try {
    manifest = await packageManifestStore.get(parsed.name, parsed.version);
  } catch (error) {
    debugLog("Could not load raw package metadata:", error);
  }
  const exactVersion =
    typeof manifest?.version === "string" && isExactNpmVersion(manifest.version)
      ? manifest.version
      : undefined;
  if (!manifest || !exactVersion) {
    return {
      path: buildRequestUrl(parsed.version).href,
      namespace: "cdn-imports",
      pluginData: { manifest } satisfies CdnModuleData,
    };
  }
  const url = buildRequestUrl(exactVersion);
  return {
    path: url.href,
    namespace: "cdn-imports",
    pluginData: {
      manifest,
      packageRootUrl: new URL(`/${parsed.name}@${exactVersion}/`, url).href,
    } satisfies CdnModuleData,
  };
}
