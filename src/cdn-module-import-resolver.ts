import { builtinModules } from "node:module";

import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { isExternalImport, isRuntimeSchemeImport, URL_RE } from "./import-specifier";
import { isCdnUrlPath, resolveCdnUrlPath } from "./module-url";
import { findBrowserModuleReplacement } from "./package-browser-map";
import { getDeclaredDependency, PackageExportError, selectPackageImport } from "./package-entries";
import { pinSatisfiesRequest } from "./package-versions";
import {
  isBrowserBuild,
  resolveDisabledModule,
  resolvePublishedModuleUrl,
} from "./published-package-resolver";

/** Uses a URL from a provider's build as the plugin itself would request that package: canonical form, pinned version. */
async function resolveProviderEmittedUrl(
  context: CdnImportsContext,
  emittedUrl: URL,
  specifier: string,
): Promise<OnResolveResult> {
  const { resolvedOptions, packageManifestStore } = context;
  const provider = findCdnProviderByUrl(emittedUrl);
  const canonical =
    provider?.canonicalizeBuiltPackageUrl?.(context, emittedUrl, specifier) ?? emittedUrl;
  if (!(canonical instanceof URL)) return { external: true, path: canonical.externalSpecifier };
  const url = canonical;
  const named = provider?.readBuiltPackageUrl(url);
  const pin = named && resolvedOptions.versions[named.name];
  if (!named || !pin || pin === named.requested)
    return { path: url.href, namespace: "cdn-imports" };

  // A provider resolves a library's peer range on its own (react@>=18 becomes the latest
  // React). The user's pin must win there too, or the bundle gets a second copy. Where builds
  // name exact versions, a range pin is resolved as it was for the app's own import.
  const pinned = provider?.buildsNameExactVersions
    ? await packageManifestStore.resolveExactVersion(named.name, pin)
    : pin;
  if (pinned === named.requested) return { path: url.href, namespace: "cdn-imports" };
  if (pinSatisfiesRequest(pinned, named.requested)) {
    return { path: named.withVersion(pinned).href, namespace: "cdn-imports" };
  }
  return {
    path: url.href,
    namespace: "cdn-imports",
    warnings: context.warnOnce(
      `"versions" pins ${named.name} to ${pin}, but a module built by the CDN imports ${named.name}@${named.requested}. The bundle contains that version as well.`,
    ),
  };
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
      return resolveProviderEmittedUrl(context, url, args.path);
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

  return context.resolveBareImport(specifier, args.kind, parent);
}
