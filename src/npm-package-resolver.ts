import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult, PluginBuild } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { CJS_EXTENSIONS } from "./import-specifier";
import { canShareJsdelivrRoot, fetchVerifiedJsdelivrRoot } from "./jsdelivr-esm-identity";
import { probeCommonJsUrl } from "./module-url";
import type { CdnPackageManifest } from "./package-entries";
import { isCommonJsImport, PackageExportError, selectPackageEntry } from "./package-entries";
import { buildProviderRequest } from "./provider-requests";

function rootSelectsSameEntry(
  build: PluginBuild,
  manifest: CdnPackageManifest,
  entry: string,
  kind: OnResolveArgs["kind"],
): boolean {
  try {
    return selectPackageEntry(manifest, undefined, kind, build.initialOptions) === entry;
  } catch (error) {
    if (!(error instanceof PackageExportError)) throw error;
    return false;
  }
}

/** Resolves an npm package to a `cdn-imports` URL; requests `parsed.version` exactly as given. */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const { resolvedOptions, build, debugLog, packageManifestStore, jsdelivrRootTransforms } =
    context;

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
  let path =
    commonJs && parsed.path && manifest.exports === undefined
      ? await probeCommonJsUrl(url, CJS_EXTENSIONS)
      : url.href;
  const jsdelivrEsm =
    !commonJs && resolvedOptions.cdn === "jsdelivr" && resolvedOptions.useJsdelivrEsm;
  if (
    jsdelivrEsm &&
    (build.initialOptions.platform ?? "browser") === "browser" &&
    // These loaders use the esbuild module ID to name their output file.
    resolvedOptions.defaultLoader !== "file" &&
    resolvedOptions.defaultLoader !== "copy" &&
    canShareJsdelivrRoot(parsed.version, subpath, manifest.module) &&
    (!parsed.path || rootSelectsSameEntry(build, manifest, subpath, kind))
  ) {
    // jsDelivr-generated imports use the root URL. esbuild needs that URL before onLoad.
    const rootUrl = buildCdnPackageUrl("jsdelivr", `${packagePath}/+esm`);
    let verified = jsdelivrRootTransforms.get(rootUrl);
    if (!verified) {
      verified = fetchVerifiedJsdelivrRoot(rootUrl, url);
      jsdelivrRootTransforms.set(rootUrl, verified);
    }
    if (await verified) path = rootUrl;
  }
  return {
    path,
    namespace: "cdn-imports",
    pluginData: { jsdelivrEsm, manifest } satisfies CdnModuleData,
  };
}
