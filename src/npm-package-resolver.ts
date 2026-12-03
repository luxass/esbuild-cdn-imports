import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import type { BuiltPackageUrl } from "./cdn-provider";
import {
  isJavaScriptPackageRequest,
  markSharedPackage,
  recordJavaScriptPackageMode,
  reportPackageVersionConflict,
} from "./duplicate-package-report";
import { isExternalImport } from "./import-specifier";
import { getDeclaredDependency } from "./package-entries";
import type { PackageImporter } from "./package-importer";
import { describeCdnModuleImporter } from "./package-importer";
import { planPackageRequest } from "./package-request-plan";
import type { PackageResolveMessages } from "./package-resolve-messages";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./package-resolve-messages";
import { describeMissingFrozenLockfileEntry } from "./package-version-lock";
import {
  findExactPackageVersion,
  findVersionInImporterDeclaredRange,
  resolvePackageVersion,
  warnUnresolvedPackageVersion,
} from "./package-version-resolver";
import { isExactNpmVersion } from "./package-versions";
import { pinSatisfiesRequest, readDependencyRequest } from "./package-versions";
import type { CdnBuildOptions } from "./plugin-options";
import { resolvePublishedPackage } from "./published-package-resolver";

/**
 * Resolves an npm package to a `cdn-imports` URL: its exact version, then the package's own
 * plan. The caller has already applied the pin rules, so `parsed.version` is what the request
 * asks for: an exact version, a range, or a tag.
 */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: Pick<ReturnType<typeof parsePackage>, "name" | "version" | "path">,
  kind: OnResolveArgs["kind"],
  importer: PackageImporter,
): Promise<OnResolveResult> {
  const subpath = parsed.path ?? "";
  const request = { name: parsed.name, subpath, kind };
  const { provider, mode, build } = planPackageRequest(
    context.resolvedOptions,
    context.build.initialOptions,
    request,
  );

  // A package that a file of the user imports is shared: the app and a library must use one
  // instance of it. Known before the version, so that a request that waits behind this one sees it.
  const sharedMessages =
    importer.origin === "user-file" ? markSharedPackage(context, parsed.name) : undefined;

  // Every request gets its exact version before its module ID is written, on every CDN and in
  // both modes. A tag or range would be a second ID for the module that an exact URL names.
  const { version, unresolved, ...versionMessages } = await resolvePackageVersion(
    context,
    provider,
    { name: parsed.name, requested: parsed.version, importer },
  );
  // A frozen lockfile has no entry for this tag or range. The import fails, and nothing is
  // requested for it.
  const { frozenLockfile } = context.buildPackageVersions.versionLock;
  if (unresolved === "frozen-lockfile-entry-missing" && frozenLockfile) {
    const text = describeMissingFrozenLockfileEntry(frozenLockfile, parsed.name, version);
    return addPackageResolveMessages({ errors: [{ text }] }, sharedMessages, versionMessages);
  }
  // Published-file resolution reads the same manifest. When that cannot be read, it reports
  // so itself, with what follows for the package's entry.
  const unresolvedMessages =
    unresolved && !(mode === "published" && unresolved === "manifest-unreadable")
      ? warnUnresolvedPackageVersion(context, provider, parsed.name, version)
      : undefined;
  const modeMessages = isJavaScriptPackageRequest(request)
    ? recordJavaScriptPackageMode(context, { ...request, version, mode }, importer)
    : undefined;

  const messages = [sharedMessages, versionMessages, unresolvedMessages, modeMessages];
  // With duplicates: "error" a report fails the build, so the second copy is not requested.
  if (hasPackageResolveErrors(...messages)) return addPackageResolveMessages({}, ...messages);

  const result: OnResolveResult =
    mode === "published"
      ? await resolvePublishedPackage(context, provider, { ...parsed, version }, kind)
      : {
          // The build's URL is the module ID, because a provider's builds import each other by it.
          path: provider.buildPackageUrl(`${parsed.name}@${version}${subpath}`, build).href,
          namespace: "cdn-imports",
        };
  return addPackageResolveMessages(result, ...messages);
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

  let conflict: PackageResolveMessages | undefined;
  if (pin && request && !declared.peer && !pinSatisfiesRequest(pin, request.version)) {
    // A dependency may need another major version than the app uses, as wrap-ansi@7 needs
    // ansi-styles@4. A peer dependency is different: it must be the app's own copy.
    parsed.version = request.version;
    // This names the cause, so it is the report of the second version of this package.
    conflict = reportPackageVersionConflict(
      context,
      parsed.name,
      `"versions" pins ${parsed.name} to ${pin}, but ${parent?.manifest?.name ?? "a package"} depends on ${parsed.name}@${request.version}. The bundle contains that version for it as well.`,
    );
  } else {
    parsed.version = pin || request?.version || parsed.version;
  }
  if (hasPackageResolveErrors(conflict)) return addPackageResolveMessages({}, conflict);
  const importer = describeCdnModuleImporter(parent, "cdn-module");
  const result = await resolveNpmPackage(context, parsed, kind, importer);
  return addPackageResolveMessages(result, conflict);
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
 * `build.deps` names, then the version in the URL. An exact version there is the one that the
 * CDN chose when it made the build, so a version that the bundle already has on the same major
 * line replaces it. A pin, or a version in the bundle, on another major line replaces it when
 * the importing package declares a range that accepts that version.
 */
export async function resolveBuiltPackageUrlImport(
  context: CdnImportsContext,
  named: BuiltPackageUrl,
  kind: OnResolveArgs["kind"],
  importerUrl: string,
): Promise<OnResolveResult> {
  const { resolvedOptions, build: esbuild } = context;
  const { provider, build } = planPackageRequest(resolvedOptions, esbuild.initialOptions, {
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
  let conflict: PackageResolveMessages | undefined;
  const importer = describeCdnModuleImporter({ responseUrl: importerUrl }, "cdn-build-url");
  const pin = resolvedOptions.versions[named.name];
  if (pin && pin !== version) {
    // A provider resolves a library's peer range on its own (react@>=18 becomes the latest
    // React). The user's pin must win there too, or the bundle gets a second copy. A range pin
    // is resolved as it is for the app's own import, so that it compares as an exact version.
    const pinned = await findExactPackageVersion(context, provider, named.name, pin, {
      origin: "user-file",
    });
    const pinApplies =
      pinned.version === version ||
      pinSatisfiesRequest(pinned.version, version) ||
      // The CDN chose the exact version on another major line than the pin. The importing
      // package may still accept the pin: its declared range says so, and the URL does not.
      (isExactNpmVersion(version) &&
        (await findVersionInImporterDeclaredRange(context, importer, named.name, [
          pinned.version,
        ])) !== undefined);
    if (pinApplies) {
      // The pin as written: the request below resolves it to the same exact version.
      version = pin;
    } else {
      // This names the cause, so it is the report of the second version of this package.
      conflict = reportPackageVersionConflict(
        context,
        named.name,
        `"versions" pins ${named.name} to ${pin}, but a module built by the CDN imports ${named.name}@${version}. The bundle contains that version as well.`,
      );
    }
  }

  if (hasPackageResolveErrors(conflict)) return addPackageResolveMessages({}, conflict);
  const result = await resolveNpmPackage(
    context,
    { name: named.name, version, path: named.subpath },
    kind,
    importer,
  );
  return addPackageResolveMessages(result, conflict);
}
