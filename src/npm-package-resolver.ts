import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { CJS_EXTENSIONS } from "./import-specifier";
import { probeCommonJsUrl } from "./module-url";
import type { CdnPackageManifest } from "./package-entries";
import { isCommonJsImport, PackageExportError, selectPackageEntry } from "./package-entries";
import { buildProviderRequest } from "./provider-requests";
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
  const { resolvedOptions, build, debugLog, packageManifestStore } = context;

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
  let manifest: CdnPackageManifest;
  try {
    manifest = await packageManifestStore.get(parsed.name, parsed.version);
  } catch (error) {
    debugLog("Could not load package metadata:", error);
    return {
      path: buildCdnPackageUrl(resolvedOptions.cdn, packagePath + (parsed.path ?? "")),
      namespace: "cdn-imports",
    };
  }
  let subpath: string;
  try {
    subpath = selectPackageEntry(manifest, parsed.path, kind, build.initialOptions);
  } catch (error) {
    if (!(error instanceof PackageExportError)) throw error;
    return { errors: [{ text: error.message }] };
  }
  const url = new URL(buildCdnPackageUrl(resolvedOptions.cdn, packagePath + subpath));
  const commonJs = isCommonJsImport(kind);
  const path =
    commonJs && parsed.path && manifest.exports === undefined
      ? await probeCommonJsUrl(url, CJS_EXTENSIONS)
      : url.href;
  return {
    path,
    namespace: "cdn-imports",
    pluginData: { manifest } satisfies CdnModuleData,
  };
}
