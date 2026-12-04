import { builtinModules } from "node:module";

import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { isExternalImport, isRuntimeSchemeImport, URL_RE } from "./import-specifier";
import { isCdnUrlPath, resolveCdnUrlPath } from "./module-url";
import { resolveBuiltPackageUrlImport } from "./npm-package-resolver";
import { findBrowserModuleReplacement } from "./package-browser-map";
import { getDeclaredDependency, PackageExportError, selectPackageImport } from "./package-entries";
import { describeCdnModuleImporter } from "./package-importer";
import type { PackageResolveMessages } from "./package-resolve-messages";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./package-resolve-messages";
import { recordPackageVersionOfBuildFile } from "./package-version-resolver";
import { isExactNpmVersion } from "./package-versions";
import {
  isBrowserBuild,
  resolveDisabledModule,
  resolvePublishedModuleUrl,
} from "./published-package-resolver";

/**
 * Records the version of another package whose file a CDN build names by path, as esm.sh's
 * build of `react-dom` names `/react@19.1.0/es2022/react.mjs`. No request asked for that
 * version, so without this the build would not report it as a second version.
 */
function recordVersionOfFileInOtherPackage(
  context: CdnImportsContext,
  url: URL,
  importerUrl: string,
): PackageResolveMessages {
  const filePackage = findCdnProviderByUrl(url)?.readModulePackage(url);
  if (!filePackage || !isExactNpmVersion(filePackage.version)) return {};
  const importer = new URL(importerUrl);
  const importerPackage = findCdnProviderByUrl(importer)?.readModulePackage(importer);
  // A file of the importing package itself came with the request for that package.
  if (importerPackage?.name === filePackage.name) return {};
  return recordPackageVersionOfBuildFile(
    context,
    filePackage.name,
    filePackage.version,
    describeCdnModuleImporter({ responseUrl: importerUrl }, "cdn-build-url", importerUrl),
  );
}

/** Resolves a URL that a provider's build names: a package by that package's own plan, anything else as written. */
function resolveBuiltModuleUrlImport(
  context: CdnImportsContext,
  url: URL,
  specifier: string,
  kind: OnResolveArgs["kind"],
  importerUrl: string,
): OnResolveResult | Promise<OnResolveResult> {
  const named = findCdnProviderByUrl(url)?.readBuiltPackageUrl(url, specifier);
  if (named) return resolveBuiltPackageUrlImport(context, named, kind, importerUrl);
  // A build output path, a published file, or a runtime substitute is a final URL. The path
  // stays as written, also when it brings a second version of a package into the bundle.
  const versionMessages = recordVersionOfFileInOtherPackage(context, url, importerUrl);
  // With duplicates: "error" the report fails the build, so the second copy is not requested.
  if (hasPackageResolveErrors(versionMessages)) {
    return addPackageResolveMessages({}, versionMessages);
  }
  return addPackageResolveMessages({ path: url.href, namespace: "cdn-imports" }, versionMessages);
}

/** Resolves an import found inside a downloaded module against that module's URL or package. */
export async function resolveCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null> {
  const { resolvedOptions, build, externals, debugLog } = context;

  debugLog("Intercepted import from CDN:", args);

  if (isExternalImport(args.path, build.initialOptions.external ?? [])) {
    return { external: true, path: args.path };
  }

  const parent = args.pluginData as CdnModuleData | undefined;
  // esm.unpkg.com builds import absolute URLs; esm.sh and jsDelivr builds import root-relative paths.
  const absolute = URL_RE.test(args.path);
  if (absolute || isCdnUrlPath(args.path)) {
    const importerUrl = parent?.responseUrl ?? args.importer;
    const url = absolute ? new URL(args.path) : resolveCdnUrlPath(args.path, importerUrl);
    // A provider's build names final URLs. Only published source omits extensions.
    const importer = new URL(importerUrl);
    if (findCdnProviderByUrl(importer)?.isBuiltModuleUrl(importer)) {
      // A relative path names a file of the same build. A root-relative path or an absolute
      // URL may name another package, which is requested like a bare import of it.
      const namesBuildFile = !absolute && !args.path.startsWith("/");
      return namesBuildFile
        ? { path: url.href, namespace: "cdn-imports" }
        : resolveBuiltModuleUrlImport(context, url, args.path, args.kind, importerUrl);
    }
    if (absolute) return { path: url.href, namespace: "cdn-imports" };
    return resolvePublishedModuleUrl(context, url, args.kind, parent, args.path.startsWith("/"));
  }

  if (args.path.startsWith(".")) return null;

  let specifier = args.path;
  const owner = parent?.manifest && parent.packageRootUrl ? parent : undefined;

  // "#name" is private to the importing package and resolves through its imports field.
  if (specifier.startsWith("#")) {
    if (!owner?.manifest || !owner.packageRootUrl) {
      return {
        errors: [
          { text: `Cannot resolve ${specifier}: its importer is not a file of an npm package.` },
        ],
      };
    }
    try {
      specifier = selectPackageImport(owner.manifest, specifier, args.kind, build.initialOptions);
    } catch (error) {
      if (!(error instanceof PackageExportError)) throw error;
      return { errors: [{ text: error.message }] };
    }
    if (specifier.startsWith("./")) {
      const url = new URL(specifier.slice(2), owner.packageRootUrl);
      return resolvePublishedModuleUrl(context, url, args.kind, owner, false);
    }
  }

  // A package's browser map can replace or remove a bare import, including a Node builtin.
  if (owner?.manifest && owner.packageRootUrl && isBrowserBuild(build)) {
    const replacement = findBrowserModuleReplacement(owner.manifest, specifier);
    if (replacement === false) return resolveDisabledModule(specifier);
    if (replacement && "file" in replacement) {
      const url = new URL(replacement.file, owner.packageRootUrl);
      return resolvePublishedModuleUrl(context, url, args.kind, owner, false);
    }
    if (replacement) specifier = replacement.module;
  }

  if (!specifier.startsWith("node:") && isExternalImport(specifier, builtinModules)) {
    // npm has packages named like builtins (events, buffer, string_decoder). Node loads the
    // package for "events/". A browser has no builtins, so a name that the importer declares
    // or the user pins is the package.
    const packageName = specifier.split("/", 1)[0] ?? specifier;
    const namesPackage =
      resolvedOptions.versions[packageName] !== undefined ||
      (parent?.manifest !== undefined &&
        getDeclaredDependency(parent.manifest, packageName) !== undefined);
    if (!specifier.endsWith("/") && !(isBrowserBuild(build) && namesPackage)) {
      return { external: true, path: specifier };
    }
    specifier = specifier.replace(/\/$/u, "");
  } else if (isExternalImport(specifier, externals)) {
    return { external: true, path: specifier };
  }

  if (isRuntimeSchemeImport(specifier)) {
    // esbuild resolves data: URLs itself.
    if (specifier.startsWith("data:")) return null;
    return {
      external: true,
      path: specifier,
      warnings: [
        {
          text: `"${specifier}" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild's "external" option to remove this warning.`,
        },
      ],
    };
  }

  return context.resolveBareImport(
    specifier,
    args.kind,
    parent,
    parent?.responseUrl ?? args.importer,
  );
}
