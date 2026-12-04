import { builtinModules } from "node:module";

import type {
  BuildResult,
  OnEndResult,
  OnResolveArgs,
  OnResolveResult,
  OnStartResult,
  PluginBuild,
} from "esbuild";

import type { CdnFetcher } from "./cdn-fetch";
import { createCdnFetcher } from "./cdn-fetch";
import { createCdnResponseCache } from "./cdn-response-cache";
import type { DuplicatePackageReports } from "./duplicate-package-report";
import { createDuplicatePackageReports } from "./duplicate-package-report";
import { resolveBareCdnImport } from "./npm-package-resolver";
import type { CdnPackageManifest } from "./package-entries";
import type { PackageImporter } from "./package-importer";
import type { PackageManifestStore } from "./package-manifest-store";
import { createPackageManifestStore } from "./package-manifest-store";
import type { PackageVersionLockfile } from "./package-version-lockfile";
import { createPackageVersionLockfile } from "./package-version-lockfile";
import type { BuildPackageVersions } from "./package-version-resolver";
import { createBuildPackageVersions } from "./package-version-resolver";
import type { CdnName, ResolvedCdnImportsOptions } from "./plugin-options";
import type { ProjectFileQuestions } from "./project-file-resolver";
import type { ProjectPackageJsonReader } from "./project-package-json";
import { createProjectPackageJsonReader } from "./project-package-json";
import type { PublishedFileProbe } from "./published-file-probe";
import { createPublishedFileProbe } from "./published-file-probe";

/**
 * The package request behind a CDN build that the `auto` mode chose. When the CDN cannot make
 * the build, the loader resolves this request as published files and loads them under the
 * module ID of the build.
 */
export interface PublishedFallbackRequest {
  /** The CDN of the request, which serves the published files too. */
  cdn: CdnName;
  name: string;
  /** The version that the request resolved to: exact, or the tag or range that the CDN did not resolve. */
  version: string;
  /** The path after the package name with its leading slash, as the import wrote it; absent for the package itself. */
  path: string | undefined;
  /** The kind of the request, which selects the published entry. It is never a `require()`: a `require()` that gets a CommonJS view of the build names the kind of an `import` here. */
  kind: OnResolveArgs["kind"];
  /** Who asked, for the report of a package that is in the bundle in two modes. */
  importer: PackageImporter;
}

/** The `pluginData` that resolve and load hooks pass along with a `cdn-imports` module. */
export interface CdnModuleData {
  /** The module's URL after redirects; relative imports in it resolve against this URL. */
  responseUrl?: string;
  /**
   * The URL that the loader requests, when it is not the module ID. Set on the resolve result
   * of a file that esbuild emits or inlines: its module ID has no query, because esbuild names
   * the emitted file, and reads the type of a data URL, from the extension of the module ID.
   */
  requestUrl?: string;
  /** The `package.json` of the published package that the module belongs to. */
  manifest?: CdnPackageManifest;
  /** Root URL, ending in `/`, of that package at its exact version; enables its browser and imports maps. */
  packageRootUrl?: string;
  /**
   * Set on the resolve result of a CDN build that the `auto` mode chose, and read by the
   * loader only. esbuild loads a module once and hands the loader the data of the request that
   * created the module, so that request decides. A build that a `cdn-build` mode asked for, and
   * a URL that a file or the `resolvePackage` hook names, has none and keeps its failure.
   */
  publishedFallback?: PublishedFallbackRequest;
}

/** State shared by the resolve and load hooks of one plugin `setup` call. */
export interface CdnImportsContext {
  resolvedOptions: ResolvedCdnImportsOptions;
  build: PluginBuild;
  /** The build's `external` option plus Node builtins, with and without the `node:` prefix. */
  externals: string[];
  /** Writes to `console.debug` only when the `debug` option is set. */
  debugLog: (...args: any[]) => void;
  /** Makes each request of the plugin, within the `network` and `limits` options; its limits belong to one build. */
  cdnFetcher: CdnFetcher;
  /** One `package.json` cache per CDN, because the `packages` option can send a package to another CDN than the global one. */
  packageManifestStores: Record<CdnName, PackageManifestStore>;
  publishedFileProbe: PublishedFileProbe;
  /** The imports for which the plugin waits for an answer of esbuild's own resolver; see `findProjectFile`. */
  projectFileQuestions: ProjectFileQuestions;
  /** Reads the project's `package.json`, which declares the versions of imports in the user's files; see the `packageJson` option. */
  projectPackageJsonReader: ProjectPackageJsonReader;
  /** Reads and writes the file that keeps the exact version of each tag and range between builds; see the `lockfile` option. */
  packageVersionLockfile: PackageVersionLockfile;
  /** The exact version that this build resolved for each package request, and who asked first. */
  buildPackageVersions: BuildPackageVersions;
  /** The duplicate packages that this build has reported, so that each package is reported once. */
  duplicatePackageReports: DuplicatePackageReports;
  /** Returns a warning list for a message the first time a build reports it, then nothing. */
  warnOnce: (text: string) => Array<{ text: string }> | undefined;
  /**
   * Starts a new build: forgets cached CDN answers, project `package.json` files, resolved
   * versions, and the warnings and duplicates already reported, and reads the lockfile again.
   * Gives a build error when the `packageJson` option names a file that cannot be read, and
   * when the lockfile is not valid.
   */
  startBuild: () => Promise<OnStartResult>;
  /**
   * Ends a build: adds the versions that the build got for tags and ranges to the lockfile.
   * Gives a build error when the lockfile cannot be written.
   */
  endBuild: (result: Pick<BuildResult, "errors">) => Promise<OnEndResult>;
  /** Resolves a bare specifier that a CDN module imports; `parent` supplies its declared ranges, and `importerUrl` is the URL of that module. */
  resolveBareImport: (
    specifier: string,
    kind: OnResolveArgs["kind"],
    parent: CdnModuleData | undefined,
    importerUrl: string,
  ) => Promise<OnResolveResult>;
}

/** Creates the shared hook state for one `setup` call; registers no hooks itself. */
export function createCdnImportsContext(
  build: PluginBuild,
  resolvedOptions: ResolvedCdnImportsOptions,
): CdnImportsContext {
  const debugLog = (...args: any[]) => {
    if (resolvedOptions.debug) {
      // eslint-disable-next-line no-console
      console.debug("[CDNImports]", ...args);
    }
  };

  const externals = [
    ...(build.initialOptions.external || []),
    ...builtinModules,
    ...builtinModules.map((it) => `node:${it}`),
  ];

  // Kept answers belong to the plugin instance, so that a rebuild of one context reuses them.
  const responseCache = createCdnResponseCache(
    resolvedOptions.cache,
    build.initialOptions.absWorkingDir ?? process.cwd(),
    debugLog,
  );
  const cdnFetcher = createCdnFetcher(
    resolvedOptions.network,
    resolvedOptions.limits,
    responseCache,
  );
  const packageManifestStores: Record<CdnName, PackageManifestStore> = {
    esm: createPackageManifestStore("esm", cdnFetcher),
    jsdelivr: createPackageManifestStore("jsdelivr", cdnFetcher),
    unpkg: createPackageManifestStore("unpkg", cdnFetcher),
  };
  // A file type the user gave a loader is a real extension, not a dotted module name.
  const publishedFileProbe = createPublishedFileProbe(
    Object.keys(build.initialOptions.loader ?? {}),
    cdnFetcher,
  );

  const reportedWarnings = new Set<string>();
  const context: CdnImportsContext = {
    resolvedOptions,
    build,
    externals,
    debugLog,
    cdnFetcher,
    packageManifestStores,
    publishedFileProbe,
    projectFileQuestions: new Set(),
    projectPackageJsonReader: createProjectPackageJsonReader(resolvedOptions.packageJson, debugLog),
    packageVersionLockfile: createPackageVersionLockfile(resolvedOptions.lockfile),
    buildPackageVersions: createBuildPackageVersions(),
    duplicatePackageReports: createDuplicatePackageReports(),
    warnOnce(text) {
      if (reportedWarnings.has(text)) return undefined;
      reportedWarnings.add(text);
      return [{ text }];
    },
    async startBuild() {
      // Each build has its own request limits and its own `buildTimeout` clock.
      cdnFetcher.startBuild();
      responseCache?.startBuild();
      for (const store of Object.values(packageManifestStores)) store.clear();
      publishedFileProbe.clear();
      reportedWarnings.clear();
      // A rebuild resolves every tag and range again, and reports its own duplicates.
      context.buildPackageVersions = createBuildPackageVersions();
      context.duplicatePackageReports = createDuplicatePackageReports();
      // A rebuild reads the project's `package.json` and the lockfile again: the user, or
      // another build, may have changed them.
      const workingDirectory = build.initialOptions.absWorkingDir ?? process.cwd();
      const [projectError, lockfile] = await Promise.all([
        context.projectPackageJsonReader.startBuild(workingDirectory),
        context.packageVersionLockfile.startBuild(workingDirectory),
      ]);
      // The entries of the lockfile answer a tag or range before a CDN is asked.
      context.buildPackageVersions = createBuildPackageVersions(lockfile.versionLock);
      const errors = [projectError, lockfile.error].flatMap((text) =>
        text === undefined ? [] : [{ text }],
      );
      return errors.length ? { errors } : {};
    },
    async endBuild(result) {
      cdnFetcher.endBuild();
      const [error, cacheWarnings = []] = await Promise.all([
        context.packageVersionLockfile.endBuild(
          context.buildPackageVersions.versionLock,
          result.errors.length > 0,
        ),
        responseCache?.endBuild(),
      ]);
      const warnings = cacheWarnings.map((text) => ({ text }));
      return {
        ...(error === undefined ? {} : { errors: [{ text: error }] }),
        ...(warnings.length ? { warnings } : {}),
      };
    },
    resolveBareImport: (specifier, kind, parent, importerUrl) =>
      resolveBareCdnImport(context, specifier, kind, parent, importerUrl),
  };
  return context;
}
