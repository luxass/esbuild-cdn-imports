import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import type { CdnPackageManifest } from "./package-entries";
import { getDeclaredDependency } from "./package-entries";
import { isExactNpmVersion, readDependencyRequest } from "./package-versions";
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

  if (resolvedOptions.cdnOptions) {
    const subpath = parsed.path ?? "";
    const requested = buildProviderRequest(
      `${parsed.name}@${parsed.version}${subpath}`,
      resolvedOptions.cdnOptions,
    );
    if (!requested.raw) return { path: requested.url.href, namespace: "cdn-imports" };

    // The provider selects the published file. The manifest gives the exact version, so that
    // two ranges share one module, and the dependency ranges of the files it serves.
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
        path: requested.url.href,
        namespace: "cdn-imports",
        pluginData: { manifest } satisfies CdnModuleData,
      };
    }
    const { url } = buildProviderRequest(
      `${parsed.name}@${exactVersion}${subpath}`,
      resolvedOptions.cdnOptions,
    );
    return {
      path: url.href,
      namespace: "cdn-imports",
      pluginData: {
        manifest,
        packageRootUrl: new URL(`/${parsed.name}@${exactVersion}/`, url).href,
      } satisfies CdnModuleData,
    };
  }
  if (providerSelectsPackageEntry(resolvedOptions, kind, parsed.path)) {
    return resolveTransformedPackage(context, parsed);
  }
  return resolveRawPackage(context, parsed, kind);
}

/** Resolves a bare specifier inside a CDN module: a pin, then its own version, then the importer's declared range. */
export async function resolveBareCdnImport(
  context: CdnImportsContext,
  specifier: string,
  kind: OnResolveArgs["kind"],
  parent: CdnModuleData | undefined,
): Promise<OnResolveResult> {
  const { versions } = context.resolvedOptions;

  let parsed: ReturnType<typeof parsePackage>;
  try {
    parsed = parsePackage(specifier);
  } catch (error) {
    return { errors: [{ text: `Cannot resolve ${specifier}: ${String(error)}` }] };
  }

  // Every bare import takes the same path as an import in the user's files, so one package
  // and version always gets one module ID.
  const hasVersion = specifier !== parsed.name + (parsed.path ?? "");
  const declaredRange =
    !hasVersion && parent?.manifest
      ? getDeclaredDependency(parent.manifest, parsed.name)
      : undefined;
  const declared =
    declaredRange === undefined ? undefined : readDependencyRequest(parsed.name, declaredRange);
  const pin = versions[parsed.name] || (declared && versions[declared.name]);
  // An `npm:` alias range names the package that is really published.
  if (declared) parsed.name = declared.name;
  parsed.version = pin || declared?.version || parsed.version;
  return resolveNpmPackage(context, parsed, kind);
}
