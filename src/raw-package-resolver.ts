import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult, PluginBuild } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { findBrowserFileReplacement } from "./package-browser-map";
import type { CdnPackageManifest } from "./package-entries";
import { isCommonJsImport, PackageExportError, selectPackageEntry } from "./package-entries";
import { isExactNpmVersion } from "./package-versions";

/** The esbuild namespace of modules that a package's `browser` field maps to `false`. */
export const DISABLED_MODULE_NAMESPACE = "cdn-imports-disabled";

/** Reports whether the build targets browsers, which is esbuild's default platform. */
export function isBrowserBuild(build: PluginBuild): boolean {
  return (build.initialOptions.platform ?? "browser") === "browser";
}

/** Resolves to an empty module, as bundlers do for a `browser` field entry of `false`. */
export function resolveDisabledModule(path: string): OnResolveResult {
  return { path, namespace: DISABLED_MODULE_NAMESPACE };
}

function toPackageFile(replacement: string): string {
  return replacement.replace(/^\.?\/+/u, "");
}

/**
 * Resolves a bare import to a published file, the way npm and a bundler would:
 * exact version first, then `exports` or the legacy entry fields, the `browser` map,
 * and a probe for an omitted extension or a directory index.
 */
export async function resolveRawPackage(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const { resolvedOptions, build, debugLog, packageManifestStore, rawFileProbe } = context;
  const { cdn } = resolvedOptions;

  let manifest: CdnPackageManifest;
  try {
    manifest = await packageManifestStore.get(parsed.name, parsed.version);
  } catch (error) {
    debugLog("Could not load package metadata:", error);
    return {
      path: buildCdnPackageUrl(cdn, `${parsed.name}@${parsed.version}${parsed.path ?? ""}`),
      namespace: "cdn-imports",
    };
  }

  // Every file URL uses the exact version, so two ranges that resolve to it share one module.
  const version =
    typeof manifest.version === "string" && isExactNpmVersion(manifest.version)
      ? manifest.version
      : parsed.version;
  const packageRootUrl = new URL(`${buildCdnPackageUrl(cdn, `${parsed.name}@${version}`)}/`).href;

  let entry: string;
  try {
    entry = selectPackageEntry(manifest, parsed.path, kind, build.initialOptions);
  } catch (error) {
    if (!(error instanceof PackageExportError)) throw error;
    return { errors: [{ text: error.message }] };
  }

  // An exports target is a complete file path. Legacy fields and subpaths follow
  // CommonJS rules: the browser map applies, and the extension or index may be omitted.
  const selectedByExports = Object.hasOwn(manifest, "exports");
  if (!selectedByExports) {
    if (entry === "") entry = "/index";
    if (isBrowserBuild(build)) {
      const replacement = findBrowserFileReplacement(manifest, `.${entry}`);
      if (replacement === false) return resolveDisabledModule(packageRootUrl + entry.slice(1));
      if (replacement !== undefined) entry = `/${toPackageFile(replacement)}`;
    }
  }

  const url = new URL(entry.slice(1), packageRootUrl);
  return {
    path: selectedByExports
      ? url.href
      : await rawFileProbe.findPublishedFile(url, isCommonJsImport(kind)),
    namespace: "cdn-imports",
    pluginData: { manifest, packageRootUrl } satisfies CdnModuleData,
  };
}

/**
 * Resolves a relative or root-relative import of a module that holds published source,
 * either a raw package file or an explicit URL.
 */
export async function resolveRawModuleUrl(
  context: CdnImportsContext,
  url: URL,
  kind: OnResolveArgs["kind"],
  parent: CdnModuleData | undefined,
  rootRelative: boolean,
): Promise<OnResolveResult> {
  const { build, rawFileProbe } = context;
  const packageRootUrl = parent?.packageRootUrl;
  const manifest = parent?.manifest;
  let target = url;
  let pluginData: CdnModuleData = {
    raw: parent?.raw,
    manifest: rootRelative ? undefined : manifest,
  };

  if (packageRootUrl && manifest && target.href.startsWith(packageRootUrl)) {
    if (isBrowserBuild(build)) {
      const packageFile = `./${target.pathname.slice(new URL(packageRootUrl).pathname.length)}`;
      const replacement = findBrowserFileReplacement(manifest, packageFile);
      if (replacement === false) return resolveDisabledModule(target.href);
      if (replacement !== undefined) target = new URL(toPackageFile(replacement), packageRootUrl);
    }
    // The file stays in its package, so its own imports use the same manifest.
    pluginData = { raw: parent.raw, manifest, packageRootUrl };
  }

  return {
    path: await rawFileProbe.findPublishedFile(target, isCommonJsImport(kind)),
    namespace: "cdn-imports",
    pluginData,
  };
}
