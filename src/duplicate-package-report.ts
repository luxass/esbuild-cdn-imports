import semverGreaterThan from "semver/functions/gt.js";

import type { CdnImportsContext } from "./cdn-imports-context";
import type { PackageRequest } from "./cdn-provider";
import type { CdnPackageManifest } from "./package-entries";
import { isCommonJsImport } from "./package-entries";
import type { PackageImporter } from "./package-importer";
import type { PackageResolveMessages } from "./package-resolve-messages";
import { readDependencyRequest } from "./package-versions";
import type { ProjectPackageJson } from "./project-package-json";
import { isPublishedAssetPath } from "./published-file-probe";

/** One exact version of a package in the build: what the first request for it asked, and who asked. */
export interface PackageVersionUse {
  version: string;
  /** The version, range, or tag that the importer asked for. */
  requested: string;
  importer: PackageImporter;
}

/** The first request for JavaScript of one `name@version` in one mode. */
interface PackageModeUse {
  importer: PackageImporter;
  /** Whether the request is a `require()`; the report then says "requires". */
  commonJs: boolean;
}

/** The JavaScript requests for one `name@version`, by the mode in which the bundle holds their module. */
interface PackageModeUses {
  /** By module ID: the first request for each CDN build that the bundle holds as a build. */
  builds: Map<string, PackageModeUse>;
  /** The first request for published files. */
  published?: PackageModeUse;
}

/** What one build has reported about packages that it contains twice, and what it knows about them: which are shared, and the modes it has seen for each. */
export interface DuplicatePackageReports {
  /**
   * Packages that the app and a library must use as one instance: a file of the user imports
   * the package, the project's `package.json` declares it, or a published package in the build
   * declares it as a peer dependency. A package with a `versions` pin is shared too, and is
   * not listed here.
   */
  sharedPackages: Set<string>;
  /** The paths of the project `package.json` files whose dependencies are already in `sharedPackages`. */
  projectFilesMarkedShared: Set<string>;
  /** Packages with a reported second version, by the general report or by a warning that names the cause. */
  packagesWithVersionReport: Set<string>;
  /** Packages with a reported second mode. */
  packagesWithModeReport: Set<string>;
  /** By `name@version`: the first JavaScript request in each mode. */
  javaScriptModeUses: Map<string, PackageModeUses>;
  /**
   * The module IDs of CDN builds that failed and whose module holds published files in their
   * place. A later request for such a module counts as a request for published files.
   */
  buildModulesWithPublishedFiles: Set<string>;
}

/** Creates the empty duplicate-report state of one build. */
export function createDuplicatePackageReports(): DuplicatePackageReports {
  return {
    sharedPackages: new Set(),
    projectFilesMarkedShared: new Set(),
    packagesWithVersionReport: new Set(),
    packagesWithModeReport: new Set(),
    javaScriptModeUses: new Map(),
    buildModulesWithPublishedFiles: new Set(),
  };
}

function writeDuplicateReport(context: CdnImportsContext, text: string): PackageResolveMessages {
  const { duplicates } = context.resolvedOptions;
  if (duplicates === "ignore") return {};
  return duplicates === "error" ? { errors: [{ text }] } : { warnings: [{ text }] };
}

/**
 * Reports that a build contains two versions of a package, once per package and build, as the
 * `duplicates` option says. A caller that knows the cause, such as a pin that a dependency's
 * range excludes, passes its own text; the general report then stays silent for that package.
 */
export function reportPackageVersionConflict(
  context: CdnImportsContext,
  packageName: string,
  text: string,
): PackageResolveMessages {
  const { packagesWithVersionReport } = context.duplicatePackageReports;
  if (packagesWithVersionReport.has(packageName)) return {};
  packagesWithVersionReport.add(packageName);
  return writeDuplicateReport(context, text);
}

function describePackageVersionUse(packageName: string, use: PackageVersionUse): string {
  const asRequested = use.requested === use.version ? "" : ` as ${packageName}@${use.requested}`;
  return `${packageName}@${use.version}, which ${use.importer.label} imports${asRequested}`;
}

function reportSecondPackageVersion(
  context: CdnImportsContext,
  packageName: string,
  first: PackageVersionUse,
  second: PackageVersionUse,
): PackageResolveMessages {
  // A pin always applies to an import in the user's own files, but another package may need the
  // major version that it asked for. So where one importer is a package, its version is the
  // pin that gives one version. Otherwise the newer version is the best guess.
  const neededByPackages = [first, second].filter((use) => use.importer.origin !== "user-file");
  const newer = semverGreaterThan(second.version, first.version, true) ? second : first;
  const pinned = neededByPackages.length === 1 ? (neededByPackages[0] ?? newer) : newer;
  return reportPackageVersionConflict(
    context,
    packageName,
    `Two versions of one package are in the bundle: ${describePackageVersionUse(packageName, first)}, and ${describePackageVersionUse(packageName, second)}. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { ${JSON.stringify(packageName)}: ${JSON.stringify(pinned.version)} } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.`,
  );
}

/**
 * Reports whether two versions of a package break things, because the app and a library must
 * use one instance of it: a file of the user imports it, the project's `package.json` declares
 * it, a published package in the build declares it as a peer dependency, or the user pinned it.
 * Two versions of any other package are what npm installs too, as `ansi-styles` 4 beside 6 in
 * one dependency tree.
 */
export function isSharedPackage(context: CdnImportsContext, packageName: string): boolean {
  return (
    context.duplicatePackageReports.sharedPackages.has(packageName) ||
    context.resolvedOptions.versions[packageName] !== undefined
  );
}

/**
 * Reports the first two versions of a package with who imports each and the pin that most
 * likely gives one version, when the package is shared and the build has two versions of it.
 * Called when the build gets a version and when a package becomes shared, so that the report
 * does not depend on which of the two comes first.
 */
export function reportTwoVersionsOfSharedPackage(
  context: CdnImportsContext,
  packageName: string,
): PackageResolveMessages {
  if (!isSharedPackage(context, packageName)) return {};
  const versions = context.buildPackageVersions.resolvedVersions.get(packageName);
  const [first, second] = versions?.values() ?? [];
  return first && second ? reportSecondPackageVersion(context, packageName, first, second) : {};
}

/** Records that a package is shared, and reports it when the build already has two versions of it. */
export function markSharedPackage(
  context: CdnImportsContext,
  packageName: string,
): PackageResolveMessages {
  const { sharedPackages } = context.duplicatePackageReports;
  if (sharedPackages.has(packageName)) return {};
  sharedPackages.add(packageName);
  return reportTwoVersionsOfSharedPackage(context, packageName);
}

/** Records each peer dependency of a published package in the build as a shared package; see `markSharedPackage`. */
export function markPeerDependenciesShared(
  context: CdnImportsContext,
  manifest: CdnPackageManifest,
): PackageResolveMessages[] {
  const peers: unknown = manifest.peerDependencies;
  if (typeof peers !== "object" || peers === null) return [];
  return Object.entries(peers).map(([name, range]) =>
    // An `npm:` alias range names the package that is really published.
    markSharedPackage(
      context,
      typeof range === "string" ? readDependencyRequest(name, range).name : name,
    ),
  );
}

/** Records each package that the project's `package.json` declares as a shared package, once per file and build; see `markSharedPackage`. */
export function markProjectDependenciesShared(
  context: CdnImportsContext,
  project: ProjectPackageJson,
): PackageResolveMessages[] {
  const { projectFilesMarkedShared } = context.duplicatePackageReports;
  if (projectFilesMarkedShared.has(project.path)) return [];
  projectFilesMarkedShared.add(project.path);
  // An `npm:` alias is listed by the package that is really published.
  return [...project.dependencies.values()].map(({ name }) => markSharedPackage(context, name));
}

/** Reports whether a package request is for JavaScript; a stylesheet or an asset path cannot be in the bundle as two copies of code. */
export function isJavaScriptPackageRequest({ kind, subpath }: PackageRequest): boolean {
  if (kind === "import-rule" || kind === "url-token") return false;
  return !isPublishedAssetPath(subpath);
}

function describePackageModeUse(use: PackageModeUse): string {
  return `${use.importer.label} ${use.commonJs ? "requires" : "imports"}`;
}

function readPackageModeUses(context: CdnImportsContext, key: string): PackageModeUses {
  const { javaScriptModeUses } = context.duplicatePackageReports;
  let uses = javaScriptModeUses.get(key);
  if (!uses) {
    uses = { builds: new Map() };
    javaScriptModeUses.set(key, uses);
  }
  return uses;
}

function reportTwoPackageModes(
  context: CdnImportsContext,
  name: string,
  key: string,
  uses: PackageModeUses,
): PackageResolveMessages {
  const { packagesWithModeReport } = context.duplicatePackageReports;
  const [built] = uses.builds.values();
  const published = uses.published;
  if (!built || !published || packagesWithModeReport.has(name)) return {};
  packagesWithModeReport.add(name);
  return writeDuplicateReport(
    context,
    `Two modes of one package are in the bundle: ${key} as a CDN build, which ${describePackageModeUse(built)}, and as published files, which ${describePackageModeUse(published)}. A require() always loads published files, so the bundle contains the package twice. To load the published files everywhere, add packages: { ${JSON.stringify(name)}: { mode: "published" } } to the plugin options.`,
  );
}

/**
 * Records the mode of a JavaScript request for `name@version`, and reports once per package and
 * build when the build has that version both as a CDN build and as published files.
 * `buildModuleId` is the module ID of the CDN build that the request resolves to, and
 * `undefined` for a request for published files. A build that failed, and whose module holds
 * published files in its place, counts as published files.
 */
export function recordJavaScriptPackageMode(
  context: CdnImportsContext,
  request: PackageRequest & { version: string; buildModuleId: string | undefined },
  importer: PackageImporter,
): PackageResolveMessages {
  const { buildModulesWithPublishedFiles } = context.duplicatePackageReports;
  const { name, version, buildModuleId } = request;
  const key = `${name}@${version}`;
  const uses = readPackageModeUses(context, key);
  const use = { importer, commonJs: isCommonJsImport(request.kind) };
  if (buildModuleId === undefined || buildModulesWithPublishedFiles.has(buildModuleId)) {
    uses.published ??= use;
  } else if (!uses.builds.has(buildModuleId)) {
    uses.builds.set(buildModuleId, use);
  }
  return reportTwoPackageModes(context, name, key, uses);
}

/**
 * Records that a CDN build of `name@version` failed and that its module holds published files in
 * its place: the module counts as published files from here on. Reports once per package and
 * build when another module still holds that version as a CDN build.
 */
export function recordPublishedFilesInPlaceOfBuild(
  context: CdnImportsContext,
  request: { name: string; version: string },
  buildModuleId: string,
  importer: PackageImporter,
): PackageResolveMessages {
  const key = `${request.name}@${request.version}`;
  const uses = readPackageModeUses(context, key);
  context.duplicatePackageReports.buildModulesWithPublishedFiles.add(buildModuleId);
  uses.builds.delete(buildModuleId);
  // A build is never requested for a require(), so the request is an import.
  uses.published ??= { importer, commonJs: false };
  return reportTwoPackageModes(context, request.name, key, uses);
}
