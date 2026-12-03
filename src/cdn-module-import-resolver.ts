import { builtinModules } from "node:module";

import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { findCdnBuildModuleRequester, recordCdnBuildModule } from "./duplicate-package-report";
import { applyEsbuildAlias } from "./esbuild-alias-option";
import { resolveAliasedCdnModuleImport } from "./esbuild-alias-resolver";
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
 * Records a file that a CDN build names by path, for the reports of a package that is in the
 * bundle twice. The path is used as written and is no package request, so no other step knows
 * the file. Two things can make it a second copy:
 * - It has another version of another package, as when esm.sh's build of `react-dom@19.0.0`
 *   names `/react@19.0.0/es2022/react.mjs` and the app has React 19.1.0.
 * - It comes from another build, as when the Node build of `react-dom` names
 *   `/react@19.1.0/node/react.mjs` and the app has `/react@19.1.0/es2022/react.mjs`.
 * `importer.moduleId` is the ID of the importing module, by which its own requester is known.
 */
function recordFileThatCdnBuildNames(
  context: CdnImportsContext,
  url: URL,
  importer: { responseUrl: string; moduleId: string },
): PackageResolveMessages[] {
  const filePackage = findCdnProviderByUrl(url)?.readModulePackage(url);
  if (!filePackage) return [];
  const importerUrl = new URL(importer.responseUrl);
  const importerPackage = findCdnProviderByUrl(importerUrl)?.readModulePackage(importerUrl);
  const namedByOtherPackage = importerPackage?.name !== filePackage.name;
  const importingModule = describeCdnModuleImporter(
    { responseUrl: importer.responseUrl },
    "cdn-build-url",
    importer.responseUrl,
  );

  // A file of the importing package itself came with the request for that package: it has the
  // version of that request, and the one who asked for the importing module asked for it too.
  const versionMessages =
    namedByOtherPackage && isExactNpmVersion(filePackage.version)
      ? recordPackageVersionOfBuildFile(
          context,
          filePackage.name,
          filePackage.version,
          importingModule,
        )
      : {};
  const requester = namedByOtherPackage
    ? importingModule
    : (findCdnBuildModuleRequester(context, importer.moduleId) ?? importingModule);
  const buildMessages = recordCdnBuildModule(context, { url, requester, namedByOtherPackage });
  return [versionMessages, buildMessages];
}

/** Uses a file URL of a CDN build as written, with the reports that the file brings. */
function resolveBuildFileAsWritten(
  context: CdnImportsContext,
  url: URL,
  importer: { responseUrl: string; moduleId: string },
): OnResolveResult {
  const messages = recordFileThatCdnBuildNames(context, url, importer);
  // With duplicates: "error" a report fails the build, so the second copy is not requested.
  if (hasPackageResolveErrors(...messages)) return addPackageResolveMessages({}, ...messages);
  return addPackageResolveMessages({ path: url.href, namespace: "cdn-imports" }, ...messages);
}

/**
 * Resolves a URL that a provider's build names: a package by that package's own plan, anything
 * else as written. A package that esbuild's `alias` option replaces is resolved as its target,
 * like a bare import of the package.
 */
function resolveBuiltModuleUrlImport(
  context: CdnImportsContext,
  url: URL,
  args: OnResolveArgs,
  importer: { responseUrl: string; moduleId: string },
): OnResolveResult | null | undefined | Promise<OnResolveResult | null | undefined> {
  const named = findCdnProviderByUrl(url)?.readBuiltPackageUrl(url, args.path);
  if (named) {
    const { alias } = context.build.initialOptions;
    const aliasTarget = applyEsbuildAlias(alias, named.name + named.subpath);
    if (aliasTarget !== undefined) return resolveAliasedCdnModuleImport(context, args, aliasTarget);
    return resolveBuiltPackageUrlImport(context, named, args.kind, importer.responseUrl);
  }
  // A build output path, a published file, or a runtime substitute is a final URL. The path
  // stays as written, also when it brings a second copy of a package into the bundle.
  return resolveBuildFileAsWritten(context, url, importer);
}

/** Resolves an import found inside a downloaded module against that module's URL or package. */
export async function resolveCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null | undefined> {
  const { resolvedOptions, build, externals, debugLog } = context;

  debugLog("Intercepted import from CDN:", args);

  // esbuild's `alias` option replaces one package with another in every file of the build.
  // esbuild applies it after the plugins, so the plugin applies it to this import itself. As in
  // esbuild, the alias comes first, and the `external` option then applies to the target. A key
  // of `alias` is a package name, so it matches no URL and no relative path.
  const aliasTarget = applyEsbuildAlias(build.initialOptions.alias, args.path);
  if (aliasTarget !== undefined) {
    debugLog("Applied esbuild's alias option:", { original: args.path, target: aliasTarget });
    return resolveAliasedCdnModuleImport(context, args, aliasTarget);
  }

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
      const importingModule = { responseUrl: importerUrl, moduleId: args.importer };
      return namesBuildFile
        ? resolveBuildFileAsWritten(context, url, importingModule)
        : resolveBuiltModuleUrlImport(context, url, args, importingModule);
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
