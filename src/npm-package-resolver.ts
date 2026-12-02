import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildProviderRequest } from "./provider-requests";
import { resolveRawPackage } from "./raw-package-resolver";
import {
  providerSelectsPackageEntry,
  resolveTransformedPackage,
} from "./transformed-package-resolver";

/** Resolves an npm package to a `cdn-imports` URL; the caller has already applied version pins. */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const { resolvedOptions, debugLog, packageManifestStore } = context;

  const packagePath = `${parsed.name}@${parsed.version}`;
  if (resolvedOptions.cdnOptions) {
    const { url, raw } = buildProviderRequest(
      packagePath + (parsed.path ?? ""),
      resolvedOptions.cdnOptions,
    );
    const manifest = raw
      ? await packageManifestStore.get(parsed.name, parsed.version).catch((error: unknown) => {
          debugLog("Could not load raw package metadata:", error);
          return undefined;
        })
      : undefined;
    return {
      path: url.href,
      namespace: "cdn-imports",
      pluginData: { raw, manifest } satisfies CdnModuleData,
    };
  }
  if (providerSelectsPackageEntry(resolvedOptions, kind)) {
    return resolveTransformedPackage(context, parsed);
  }
  return resolveRawPackage(context, parsed, kind);
}
