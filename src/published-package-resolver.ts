import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult, PluginBuild } from "esbuild";

import { fetchFromCdn } from "./cdn-fetch";
import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import type { CdnProvider } from "./cdn-provider";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { markPeerDependenciesShared } from "./duplicate-package-report";
import { findBrowserFileReplacement } from "./package-browser-map";
import type { CdnPackageManifest } from "./package-entries";
import {
  declaresNoSideEffects,
  isCommonJsImport,
  PackageExportError,
  readExactManifestVersion,
  selectPackageEntry,
} from "./package-entries";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./package-resolve-messages";
import { isTypeScriptModuleUrl } from "./published-file-probe";

/** The esbuild namespace of modules that a package's `browser` field maps to `false`. */
export const DISABLED_MODULE_NAMESPACE = "cdn-imports-disabled";

/** The source of a module that a package's `browser` field maps to `false`: an empty CommonJS module, as bundlers load one. */
export const DISABLED_MODULE_CONTENTS = "module.exports = {};";

/** Reports whether the build targets browsers, which is esbuild's default platform. */
export function isBrowserBuild(build: PluginBuild): boolean {
  return (build.initialOptions.platform ?? "browser") === "browser";
}

/** Resolves to an empty module, as bundlers do for a `browser` field entry of `false`. */
export function resolveDisabledModule(path: string): OnResolveResult {
  return { path, namespace: DISABLED_MODULE_NAMESPACE };
}

/** Returns the URL that serves a published file as it is; a CDN that builds file paths, as esm.sh does, needs a mark on it. */
export function toPublishedFileUrl(url: URL): URL {
  return findCdnProviderByUrl(url)?.toPublishedFileUrl?.(url) ?? url;
}

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/u;

/**
 * Passes the `sideEffects` field of a package on to esbuild for one published file. esbuild
 * reads the field itself only for a package on disk. With `sideEffects: false` in the result,
 * esbuild removes the module when nothing uses its exports.
 *
 * Only a script gets it. A package with `"sideEffects": false` can publish a stylesheet, and an
 * import of a stylesheet is there for its effect.
 */
function readPublishedFileSideEffects(
  owner: Pick<CdnModuleData, "manifest" | "packageRootUrl">,
  fileUrl: string,
): Pick<OnResolveResult, "sideEffects"> {
  const { manifest, packageRootUrl } = owner;
  if (!manifest || !packageRootUrl || !fileUrl.startsWith(packageRootUrl)) return {};
  // The patterns of the field name files as the package has them, so the path is compared as
  // the URL writes it: a name that needs no encoding in a URL is the same in both.
  const rootPath = new URL(packageRootUrl).pathname;
  const packageFile = new URL(fileUrl).pathname.slice(rootPath.length);
  if (!SCRIPT_FILE.test(packageFile)) return {};
  return declaresNoSideEffects(manifest, packageFile) ? { sideEffects: false } : {};
}

/** Reads the entry of a subdirectory with its own `package.json`, as `rxjs/operators` has. */
async function readDirectoryPackageEntry(
  build: PluginBuild,
  directory: URL,
  kind: OnResolveArgs["kind"],
): Promise<URL | undefined> {
  const response = await fetchFromCdn(new URL("package.json", directory));
  if (!response.ok) return undefined;
  const nested = (await response.json()) as Partial<CdnPackageManifest>;
  // Such a file only points at an entry; exports belong to the package's root manifest.
  const entry = selectPackageEntry(
    { ...nested, name: nested.name ?? "", exports: undefined },
    undefined,
    kind,
    build.initialOptions,
  );
  // The directory URL may carry a published-file mark, which a relative URL drops.
  return entry ? toPublishedFileUrl(new URL(entry.slice(1), directory)) : undefined;
}

/** Resolves a bare import to a published file on the provider's CDN: entry, `browser` map, then a file probe. The caller has resolved `parsed.version` to an exact version where the CDN gave one. */
export async function resolvePublishedPackage(
  context: CdnImportsContext,
  provider: CdnProvider,
  parsed: Pick<ReturnType<typeof parsePackage>, "name" | "version" | "path">,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const { debugLog } = context;
  const cdn = provider.name;
  const packageManifestStore = context.packageManifestStores[cdn];
  // "pkg/" names the package itself, not a subpath.
  const subpath = parsed.path === "/" ? undefined : parsed.path;

  let manifest: CdnPackageManifest;
  try {
    manifest = await packageManifestStore.get(parsed.name, parsed.version);
  } catch (error) {
    debugLog("Could not load package metadata:", error);
    const path = toPublishedFileUrl(
      new URL(buildCdnPackageUrl(cdn, `${parsed.name}@${parsed.version}${subpath ?? ""}`)),
    ).href;
    return {
      path,
      namespace: "cdn-imports",
      warnings: context.warnOnce(
        `Could not read package.json of ${parsed.name}@${parsed.version} (${error instanceof Error ? error.message : String(error)}). The plugin requests ${path} as written, without the package's entry fields or dependency versions.`,
      ),
    };
  }

  // A peer dependency must be the app's own copy, so two versions of it are reported.
  const peerMessages = markPeerDependenciesShared(context, manifest);
  // With duplicates: "error" that report fails the build, so no file is requested.
  if (hasPackageResolveErrors(...peerMessages))
    return addPackageResolveMessages({}, ...peerMessages);
  const result = await resolvePublishedPackageFile(context, provider, parsed, kind, manifest);
  return addPackageResolveMessages(result, ...peerMessages);
}

/** Selects the file of a published package whose manifest was read: entry, `browser` map, then a file probe. */
async function resolvePublishedPackageFile(
  context: CdnImportsContext,
  provider: CdnProvider,
  parsed: Pick<ReturnType<typeof parsePackage>, "name" | "version" | "path">,
  kind: OnResolveArgs["kind"],
  manifest: CdnPackageManifest,
): Promise<OnResolveResult> {
  const { build, publishedFileProbe } = context;
  const cdn = provider.name;
  const subpath = parsed.path === "/" ? undefined : parsed.path;

  // Every file URL uses the exact version, so two ranges that resolve to it share one module.
  const exactVersion = readExactManifestVersion(manifest);
  const version = exactVersion ?? parsed.version;
  const packageRootUrl = `${buildCdnPackageUrl(cdn, `${parsed.name}@${version}`)}/`;
  // Without an exact version a CDN may redirect out of this root, so files cannot be matched to it.
  const owner: CdnModuleData = { manifest, packageRootUrl: exactVersion && packageRootUrl };

  let entry: string;
  try {
    entry = selectPackageEntry(manifest, subpath, kind, build.initialOptions);
  } catch (error) {
    if (!(error instanceof PackageExportError)) throw error;
    return { errors: [{ text: error.message }] };
  }

  // An exports target is a complete file path. Legacy fields and subpaths follow CommonJS
  // rules: the browser map applies, and the extension or directory index may be omitted.
  const selectedByExports = manifest.exports != null;
  if (selectedByExports) {
    const path = toPublishedFileUrl(new URL(entry.slice(1), packageRootUrl)).href;
    return {
      path,
      namespace: "cdn-imports",
      pluginData: owner,
      ...readPublishedFileSideEffects(owner, path),
    };
  }

  if (entry === "") entry = "/index";
  if (isBrowserBuild(build)) {
    const replacement = findBrowserFileReplacement(manifest, `.${entry}`);
    if (replacement === false) return resolveDisabledModule(packageRootUrl + entry.slice(1));
    if (replacement && "module" in replacement) {
      // The entry file is never loaded. Its URL still says who asks for the module in its place.
      const replacedEntryUrl = toPublishedFileUrl(new URL(entry.slice(1), packageRootUrl)).href;
      return context.resolveBareImport(replacement.module, kind, owner, replacedEntryUrl);
    }
    if (replacement) entry = `/${replacement.file}`;
  }

  // The probe keeps the query of this URL on every candidate that it requests.
  const url = toPublishedFileUrl(new URL(entry.slice(1), packageRootUrl));
  const path = await publishedFileProbe.findPublishedFile(url, {
    commonJs: isCommonJsImport(kind),
    // Only a subpath import can name a directory that has its own package.json.
    readDirectoryEntry: subpath
      ? (directory) => readDirectoryPackageEntry(build, directory, kind)
      : undefined,
  });
  return {
    path,
    namespace: "cdn-imports",
    pluginData: owner,
    ...readPublishedFileSideEffects(owner, path),
  };
}

/** Resolves a relative or root-relative import of published source: a package file or an explicit URL. */
export async function resolvePublishedModuleUrl(
  context: CdnImportsContext,
  url: URL,
  kind: OnResolveArgs["kind"],
  parent: CdnModuleData | undefined,
  rootRelative: boolean,
): Promise<OnResolveResult> {
  const { build, publishedFileProbe } = context;
  const packageRootUrl = parent?.packageRootUrl;
  const manifest = parent?.manifest;
  let target = url;
  let pluginData: CdnModuleData;

  if (!packageRootUrl) {
    // The package root is unknown. A relative import most likely stays in the package.
    pluginData = { manifest: rootRelative ? undefined : manifest };
  } else if (manifest && target.href.startsWith(packageRootUrl)) {
    if (isBrowserBuild(build)) {
      const packageFile = `./${target.pathname.slice(new URL(packageRootUrl).pathname.length)}`;
      const replacement = findBrowserFileReplacement(manifest, packageFile);
      if (replacement === false) return resolveDisabledModule(target.href);
      if (replacement && "module" in replacement) {
        // The module that wrote the import asks, or else the file that the map replaces.
        const importerUrl = parent.responseUrl ?? target.href;
        return context.resolveBareImport(replacement.module, kind, parent, importerUrl);
      }
      if (replacement) target = new URL(replacement.file, packageRootUrl);
    }
    // The file stays in its package, so its own imports use the same manifest.
    pluginData = { manifest, packageRootUrl };
  } else {
    // The import left the package, so the importer's manifest says nothing about the target.
    pluginData = {};
  }

  // A relative import drops the query of its importer, and with it a published-file mark.
  const path = await publishedFileProbe.findPublishedFile(toPublishedFileUrl(target), {
    commonJs: isCommonJsImport(kind),
    // TypeScript source imports "./impl" and "./impl.js" for the file "impl.ts".
    typeScriptImporter: isTypeScriptModuleUrl(parent?.responseUrl),
  });
  return {
    path,
    namespace: "cdn-imports",
    pluginData,
    ...readPublishedFileSideEffects(pluginData, path),
  };
}
