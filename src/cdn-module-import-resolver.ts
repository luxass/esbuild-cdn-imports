import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { isProviderBuiltModuleUrl } from "./cdn-providers";
import { isExternalImport, isRuntimeSchemeImport } from "./import-specifier";
import { isCdnUrlPath, resolveCdnUrlPath } from "./module-url";
import { resolveNpmPackage } from "./npm-package-resolver";
import { findBrowserModuleReplacement } from "./package-browser-map";
import { getDeclaredDependency, PackageExportError, selectPackageImport } from "./package-entries";
import { readDependencyRequest } from "./package-versions";
import { isBrowserBuild, resolveDisabledModule, resolveRawModuleUrl } from "./raw-package-resolver";

/** Resolves an import found inside a downloaded module against that module's URL or package. */
export async function resolveCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null> {
  const { resolvedOptions, build, externals, debugLog } = context;

  debugLog("Intercepted import from CDN:", args);

  const userExternals = build.initialOptions.external ?? [];
  if (isExternalImport(args.path, userExternals)) {
    return { external: true, path: args.path };
  }

  const parent = args.pluginData as CdnModuleData | undefined;
  if (isCdnUrlPath(args.path)) {
    const importerUrl = parent?.packageUrl ?? args.importer;
    const url = resolveCdnUrlPath(args.path, importerUrl);
    // A provider's build names final URLs. Only published source omits extensions.
    if (isProviderBuiltModuleUrl(new URL(importerUrl))) {
      return { path: url.href, namespace: "cdn-imports" };
    }
    return resolveRawModuleUrl(context, url, args.kind, parent, args.path.startsWith("/"));
  }

  if (args.path.startsWith(".")) return null;

  let specifier = args.path;
  // "#name" is private to the importing package and resolves through its imports field.
  if (specifier.startsWith("#")) {
    if (!parent?.manifest || !parent.packageRootUrl) {
      return {
        errors: [
          { text: `Cannot resolve ${specifier}: its importer is not a file of an npm package.` },
        ],
      };
    }
    try {
      specifier = selectPackageImport(parent.manifest, specifier, args.kind, build.initialOptions);
    } catch (error) {
      if (!(error instanceof PackageExportError)) throw error;
      return { errors: [{ text: error.message }] };
    }
    if (specifier.startsWith("./")) {
      const url = new URL(specifier.slice(2), parent.packageRootUrl);
      return resolveRawModuleUrl(context, url, args.kind, parent, false);
    }
  }
  // A package's browser map can replace or remove a bare import, including a Node builtin.
  if (parent?.manifest && parent.packageRootUrl && isBrowserBuild(build)) {
    const replacement = findBrowserModuleReplacement(parent.manifest, specifier);
    if (replacement === false) return resolveDisabledModule(specifier);
    if (replacement?.startsWith(".")) {
      const url = new URL(replacement.replace(/^\.?\/+/u, ""), parent.packageRootUrl);
      return resolveRawModuleUrl(context, url, args.kind, parent, false);
    }
    if (replacement !== undefined) specifier = replacement;
  }

  if (isExternalImport(specifier, externals)) {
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

  // Every bare package import takes the same path as an import in the user's files, so one
  // package and version always gets one module ID. A pin wins over a version in the specifier;
  // without either, the importing package's declared dependency range applies.
  const parsed = parsePackage(specifier);
  const hasVersion = specifier !== parsed.name + (parsed.path ?? "");
  const declaredRange =
    !hasVersion && parent?.manifest
      ? getDeclaredDependency(parent.manifest, parsed.name)
      : undefined;
  const declared =
    declaredRange === undefined ? undefined : readDependencyRequest(parsed.name, declaredRange);
  const pin =
    resolvedOptions.versions[parsed.name] || (declared && resolvedOptions.versions[declared.name]);
  // An `npm:` alias range names the package that is really published.
  if (declared) parsed.name = declared.name;
  parsed.version = pin || declared?.version || parsed.version;
  return resolveNpmPackage(context, parsed, args.kind);
}
