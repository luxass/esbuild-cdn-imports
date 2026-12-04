import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { cdnProviders } from "./cdn-provider-registry";
import { markProjectDependenciesShared } from "./duplicate-package-report";
import { applyEsbuildAlias, isAliasedFilePath } from "./esbuild-alias-option";
import { isExternalImport, isRuntimeSchemeImport } from "./import-specifier";
import { resolveNpmPackage } from "./npm-package-resolver";
import { describeUserFileImporter } from "./package-importer";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./package-resolve-messages";
import { isBrowserBuild } from "./published-package-resolver";

/**
 * Resolves an import written in the user's own files; `null` leaves the import to esbuild.
 * The version of a package is, in order: its `versions` pin, the version in the specifier, the
 * range that the project's `package.json` declares, and `latest`. An import that esbuild's
 * `alias` option replaces is resolved as the import of its target; `aliasApplied` says that
 * `args.path` is such a target already.
 */
export async function resolveSourceImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
  { aliasApplied = false }: { aliasApplied?: boolean } = {},
): Promise<OnResolveResult | null | undefined> {
  const { resolvedOptions, build, externals, debugLog, projectPackageJsonReader } = context;
  const { packageVersionLockfile } = context;

  if (args.kind === "entry-point") {
    return null;
  }

  if (args.path.startsWith(".")) {
    if (resolvedOptions.relativeImportsHandler) {
      return resolvedOptions.relativeImportsHandler(args, build);
    }
    return null;
  }

  // esbuild's `alias` option replaces one package with another. esbuild applies it after the
  // plugins, so the plugin applies it here, one time for an import. As in esbuild, the alias
  // comes first: `exclude` and esbuild's `external` option then apply to the target.
  if (!aliasApplied) {
    const target = applyEsbuildAlias(build.initialOptions.alias, args.path);
    if (target !== undefined) {
      debugLog("Applied esbuild's alias option:", { original: args.path, target });
      // esbuild resolves a file path, and it applies the alias itself to do so.
      if (isAliasedFilePath(target)) return null;
      return resolveSourceImport(context, { ...args, path: target }, { aliasApplied: true });
    }
  }

  // A provider may accept a path copied from its own pages, as jsDelivr does for /npm/….
  const providerPath = cdnProviders[resolvedOptions.cdn].resolveSourcePath?.(args.path);
  if (providerPath !== undefined) {
    debugLog("Resolved provider path:", { original: args.path, resolved: providerPath });
    return { path: providerPath, namespace: "cdn-imports" };
  }

  // cdn-resolve v3 only parses npm names; runtime schemes can still be external.
  if (isRuntimeSchemeImport(args.path) && isExternalImport(args.path, externals)) {
    return { external: true, path: args.path };
  }

  let parsed: ReturnType<typeof parsePackage>;
  try {
    parsed = parsePackage(args.path);
  } catch (e) {
    debugLog("Error parsing package:", e);
    return null;
  }

  if (resolvedOptions.exclude.includes(parsed.name)) {
    return null;
  }

  // A name in `externals` is in esbuild's `external` option or is a Node builtin. A browser has
  // no builtins, and npm has packages named like them, such as "events" and "buffer". So in a
  // browser build such a name can still mean the npm package, unless the user made it external.
  const external = isExternalImport(args.path, externals);
  const mayNameBrowserPackage =
    isBrowserBuild(build) &&
    !args.path.startsWith("node:") &&
    !isExternalImport(args.path, build.initialOptions.external ?? []);
  if (external && !mayNameBrowserPackage) {
    return {
      external: true,
      path: args.path,
    };
  }

  // The `packageJson` option names a file that cannot be read, or the lockfile is not valid.
  // The build has failed with that error at its start, so nothing is requested for it.
  if (
    projectPackageJsonReader.failedAtBuildStart() ||
    packageVersionLockfile.failedAtBuildStart()
  ) {
    return { external: true, path: args.path };
  }

  const project = await projectPackageJsonReader.findProjectPackageJson(args.resolveDir);

  // A `versions` pin, or an entry in the project's `package.json`, says that a builtin's name
  // means the npm package. Without either, the import is the builtin and stays external.
  const namesBrowserPackage =
    resolvedOptions.versions[parsed.name] !== undefined ||
    project?.dependencies.has(parsed.name) === true;
  if (external && !namesBrowserPackage) {
    return {
      external: true,
      path: args.path,
    };
  }

  // A package that the project declares is shared: the app and a library must use one instance.
  const sharedMessages = project ? markProjectDependenciesShared(context, project) : [];
  if (hasPackageResolveErrors(...sharedMessages)) {
    return addPackageResolveMessages({}, ...sharedMessages);
  }

  // A version in the specifier wins over the project's range, and also over an `npm:` alias
  // there: `my-alias@1.2.3` asks for the package of that name.
  const hasVersion = args.path !== parsed.name + (parsed.path ?? "");
  const declared = hasVersion ? undefined : project?.dependencies.get(parsed.name);
  const pin =
    resolvedOptions.versions[parsed.name] || (declared && resolvedOptions.versions[declared.name]);
  if (declared && project) {
    if (!pin) {
      debugLog("Version from the project's package.json:", {
        packageJson: project.path,
        import: args.path,
        field: declared.field,
        range: declared.range,
        requested: `${declared.name}@${declared.version}`,
      });
    }
    // An `npm:` alias range names the package that is really published.
    parsed.name = declared.name;
  }
  // The project's range is the request of this import only. It is not a pin: another request
  // for the package shares the version that this one resolves, where its own range allows it.
  parsed.version = pin || declared?.version || parsed.version;

  const importer = describeUserFileImporter(build, args);
  // `exclude`, esbuild's `external` option, and the pin rules above run in front of the
  // `resolvePackage` hook, which this call asks. An external import keeps the specifier as written.
  const result = await resolveNpmPackage(context, parsed, args.kind, importer, {
    specifier: args.path,
  });
  return addPackageResolveMessages(result, ...sharedMessages);
}
