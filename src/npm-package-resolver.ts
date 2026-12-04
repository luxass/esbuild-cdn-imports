import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import type { BuiltPackageUrl } from "./cdn-provider";
import { isExternalImport } from "./import-specifier";
import { getDeclaredDependency } from "./package-entries";
import { planPackageRequest } from "./package-request-plan";
import { pinSatisfiesRequest, readDependencyRequest } from "./package-versions";
import type { CdnBuildOptions } from "./plugin-options";
import { resolveProviderBuildVersion } from "./provider-build-version";
import { resolvePublishedPackage } from "./published-package-resolver";

/** Resolves an npm package to a `cdn-imports` URL by the package's own plan; the caller has already applied version rules. */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: Pick<ReturnType<typeof parsePackage>, "name" | "version" | "path">,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const subpath = parsed.path ?? "";
  const { provider, mode, build } = planPackageRequest(
    context.resolvedOptions,
    context.build.initialOptions,
    { name: parsed.name, subpath, kind },
  );
  if (mode === "published") return resolvePublishedPackage(context, provider, parsed, kind);

  // The build's URL is the module ID, because a provider's builds import each other by it.
  // Where they do so by exact version, a tag or range would be a second ID for the same build.
  const { version, warnings } = provider.buildsNameExactVersions
    ? await resolveProviderBuildVersion(context, provider, parsed)
    : { version: parsed.version, warnings: undefined };
  return {
    path: provider.buildPackageUrl(`${parsed.name}@${version}${subpath}`, build).href,
    namespace: "cdn-imports",
    warnings,
  };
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
  const declared =
    !hasVersion && parent?.manifest
      ? getDeclaredDependency(parent.manifest, parsed.name)
      : undefined;
  // An `npm:` alias range names the package that is really published.
  const request = declared && readDependencyRequest(parsed.name, declared.range);
  const pin = versions[parsed.name] || (request && versions[request.name]);
  if (request) parsed.name = request.name;

  let warnings: OnResolveResult["warnings"];
  if (pin && request && !declared.peer && !pinSatisfiesRequest(pin, request.version)) {
    // A dependency may need another major version than the app uses, as wrap-ansi@7 needs
    // ansi-styles@4. A peer dependency is different: it must be the app's own copy.
    parsed.version = request.version;
    warnings = context.warnOnce(
      `"versions" pins ${parsed.name} to ${pin}, but ${parent?.manifest?.name ?? "a package"} depends on ${parsed.name}@${request.version}. The bundle contains that version for it as well.`,
    );
  } else {
    parsed.version = pin || request?.version || parsed.version;
  }
  const result = await resolveNpmPackage(context, parsed, kind);
  return warnings ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
}

function readBuildDependencyVersion(build: CdnBuildOptions, packageName: string) {
  const dependency = build.deps?.find((entry) => entry.startsWith(`${packageName}@`));
  return dependency?.slice(packageName.length + 1);
}

function buildLeavesPackageExternal(build: CdnBuildOptions, packageName: string): boolean {
  return build.external === true || (build.external?.includes(packageName) ?? false);
}

/**
 * Resolves a package that a URL in a CDN build names, like a bare import of that package: its
 * version, then its own plan. The version is a compatible `versions` pin, then the version that
 * `build.deps` names, then the version in the URL.
 */
export async function resolveBuiltPackageUrlImport(
  context: CdnImportsContext,
  named: BuiltPackageUrl,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  const { resolvedOptions, build: esbuild } = context;
  const { provider, mode, build } = planPackageRequest(resolvedOptions, esbuild.initialOptions, {
    name: named.name,
    subpath: named.subpath,
    kind,
  });

  // A build may import a package by URL although `build.external` lists it: esm.unpkg.com
  // answers with a build that it cached for a request without that option.
  const bareSpecifier = named.name + named.subpath;
  if (
    buildLeavesPackageExternal(build, named.name) &&
    isExternalImport(bareSpecifier, esbuild.initialOptions.external ?? [])
  ) {
    return { external: true, path: bareSpecifier };
  }

  let version = readBuildDependencyVersion(build, named.name) ?? named.requested;
  let warnings: OnResolveResult["warnings"];
  const pin = resolvedOptions.versions[named.name];
  if (pin && pin !== version) {
    // A provider resolves a library's peer range on its own (react@>=18 becomes the latest
    // React). The user's pin must win there too, or the bundle gets a second copy. Where the
    // request uses an exact version, a range pin is resolved as it is for the app's own import.
    const pinned =
      mode === "published" || provider.buildsNameExactVersions
        ? await context.packageManifestStores[provider.name].resolveExactVersion(named.name, pin)
        : pin;
    if (pinned === version || pinSatisfiesRequest(pinned, version)) {
      // The pin as written: the request below resolves it from the manifest that is cached now.
      version = pin;
    } else {
      warnings = context.warnOnce(
        `"versions" pins ${named.name} to ${pin}, but a module built by the CDN imports ${named.name}@${version}. The bundle contains that version as well.`,
      );
    }
  }

  const result = await resolveNpmPackage(
    context,
    { name: named.name, version, path: named.subpath },
    kind,
  );
  return warnings ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
}
