import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { cdnProviders } from "./cdn-provider-registry";
import { markProjectDependenciesShared } from "./duplicate-package-report";
import { applyEsbuildAlias, isAliasedFilePath } from "./esbuild-alias-option";
import {
  isExternalImport,
  isRuntimeSchemeImport,
  warnRuntimeSchemeImport,
} from "./import-specifier";
import { resolveNpmPackage } from "./npm-package-resolver";
import { describeUserFileImporter } from "./package-importer";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./package-resolve-messages";
import { findProjectFile, isProjectFileQuestion } from "./project-file-resolver";
import { isBrowserBuild } from "./published-package-resolver";

// esbuild resolves a `data:` URL itself, and it reports its own error for a `file:` URL.
const SCHEME_THAT_ESBUILD_READS = /^(?:data|file):/iu;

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

  // The second case is the plugin's own question to esbuild's resolver, which esbuild hands
  // to every plugin first.
  if (args.kind === "entry-point" || isProjectFileQuestion(context, args)) {
    return null;
  }

  if (args.path.startsWith(".")) {
    if (resolvedOptions.relativeImportsHandler) {
      return resolvedOptions.relativeImportsHandler(args, build);
    }
    return null;
  }

  // With esbuild's `packages: "external"`, every package import stays in the output. esbuild
  // applies the option in its own resolver, after the plugins and after `alias`, so the plugin
  // leaves each import to it and requests nothing. An absolute path is no package import.
  if (build.initialOptions.packages === "external" && !args.path.startsWith("/")) {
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

  // An import with a scheme, such as "node:fs" or "cloudflare:email", names a module of the
  // runtime and no npm package. It stays external, as it does inside a package. The warning
  // tells the user so, unless esbuild's `external` option or Node itself knows the module.
  if (isRuntimeSchemeImport(args.path)) {
    if (SCHEME_THAT_ESBUILD_READS.test(args.path)) return null;
    // `exclude` leaves the name to esbuild and to a plugin that comes after this one.
    if (resolvedOptions.exclude.includes(args.path)) return null;
    if (isExternalImport(args.path, externals)) return { external: true, path: args.path };
    return {
      external: true,
      path: args.path,
      warnings: [{ text: warnRuntimeSchemeImport(args.path) }],
    };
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

  // An entry of esbuild's `external` option names a package without a version. The plugin
  // lets an import carry one, so "dep@1.0.0" and "dep@1.0.0/sub" match the entries "dep" and
  // "dep/sub" too. The import stays in the output as written.
  const userExternals = build.initialOptions.external ?? [];
  const withoutVersion = parsed.name + (parsed.path ?? "");
  if (
    isExternalImport(args.path, userExternals) ||
    isExternalImport(withoutVersion, userExternals)
  ) {
    return { external: true, path: args.path };
  }

  // A Node builtin stays external. A browser has no builtins, and npm has packages named like
  // them, such as "events" and "buffer". So in a browser build such a name can still mean the
  // npm package.
  const external = isExternalImport(args.path, externals);
  const mayNameBrowserPackage = isBrowserBuild(build) && !args.path.startsWith("node:");
  if (external && !mayNameBrowserPackage) {
    return {
      external: true,
      path: args.path,
    };
  }

  // A file of the project wins over a package of the same name: tsconfig `paths` and `baseUrl`
  // map such a name to a file, and in a stylesheet "theme.css" is the file beside it.
  const projectFile = await findProjectFile(context, args);
  if (projectFile) return projectFile;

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
