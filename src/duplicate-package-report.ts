import semverGreaterThan from "semver/functions/gt.js";

import type { CdnImportsContext } from "./cdn-imports-context";
import type { CdnBuildFileVariant, PackageRequest } from "./cdn-provider";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import type { CdnPackageManifest } from "./package-entries";
import { isCommonJsImport } from "./package-entries";
import type { PackageImporter } from "./package-importer";
import { readDependencyRequest } from "./package-versions";
import type { PackageResolveMessages } from "./plugin-messages";
import { addPackageResolveMessages } from "./plugin-messages";
import type { CdnBuildOptions } from "./plugin-options";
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
  /**
   * The name of the package whose CDN build names the file by path, such as `react-dom` for
   * `/react@19.1.0/es2022/react.mjs`. No setting of the named package changes that path, so
   * the report names this package too.
   */
  namedByBuildOf?: string;
}

/** The JavaScript requests for one `name@version`, by the mode in which the bundle holds their module. */
interface PackageModeUses {
  /** By module ID: the first request for each CDN build that the bundle holds as a build. */
  builds: Map<string, PackageModeUse>;
  /** The first request for published files. */
  published?: PackageModeUse;
}

/** One CDN build of a file of `name@version` in the bundle: the first module of that build. */
interface PackageBuildUse {
  variant: CdnBuildFileVariant;
  /** Who asked for the module: the importer of the package request that led to it, or the package whose build names the file by path. */
  requester: PackageImporter;
  /**
   * Whether the build of another package names the file by path. That build decides which
   * file it names, so only the package's own request can follow it.
   */
  namedByOtherPackage: boolean;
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
  /** The reports of this build, as `kind name`, such as `versions react`: each package gets each kind of report once. */
  reported: Set<`${DuplicateReportKind} ${string}`>;
  /** By package name, then by version and file: each CDN build that the bundle holds that file from, in the order they came. */
  buildFileUses: Map<string, Map<string, PackageBuildUse[]>>;
  /** By module ID: who asked for a module of a CDN build first. A file of the same package that the module names has the same requester. */
  buildModuleRequesters: Map<string, PackageImporter>;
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
    reported: new Set(),
    buildFileUses: new Map(),
    buildModuleRequesters: new Map(),
    javaScriptModeUses: new Map(),
    buildModulesWithPublishedFiles: new Set(),
  };
}

/** The three ways in which a bundle can hold one package twice. */
type DuplicateReportKind = "versions" | "modes" | "builds";

function hasDuplicateReport(context: CdnImportsContext, kind: DuplicateReportKind, name: string) {
  return context.duplicatePackageReports.reported.has(`${kind} ${name}`);
}

/** Writes a report as the `duplicates` option says, once per kind, package, and build. */
function writeDuplicateReport(
  context: CdnImportsContext,
  kind: DuplicateReportKind,
  name: string,
  text: string,
): PackageResolveMessages {
  if (hasDuplicateReport(context, kind, name)) return {};
  context.duplicatePackageReports.reported.add(`${kind} ${name}`);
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
  return writeDuplicateReport(context, "versions", packageName, text);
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

function joinWithAnd(parts: string[]): string {
  if (parts.length < 3) return parts.join(" and ");
  return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1) ?? ""}`;
}

/** Describes a build in words that a user knows from the `build` option, such as `built for node with conditions worker`. */
function describeCdnBuildVariant({ settings, unreadSettings }: CdnBuildFileVariant): string {
  const { target, conditions, deps, alias, dev, external } = settings;
  const parts: string[] = [];
  if (conditions?.length) parts.push(`conditions ${conditions.join(", ")}`);
  if (deps?.length) parts.push(`deps ${deps.join(", ")}`);
  if (external === true) parts.push("every dependency external");
  else if (external?.length) parts.push(`external ${external.join(", ")}`);
  if (alias && Object.keys(alias).length) {
    const pairs = Object.entries(alias).map(([from, to]) => `${from}:${to}`);
    parts.push(`alias ${pairs.join(", ")}`);
  }
  if (unreadSettings) parts.push(`the settings ${JSON.stringify(unreadSettings)}`);

  let words = dev ? "built as a development build" : "built";
  if (target) words += ` for ${target}`;
  if (parts.length) words += ` with ${joinWithAnd(parts)}`;
  return words === "built" ? "built with the default settings" : words;
}

// The value that turns a build setting off in a `packages` entry, where an absent key would
// leave the global value in place. A target has none.
const BUILD_SETTINGS_OFF: CdnBuildOptions = {
  conditions: [],
  deps: [],
  alias: {},
  dev: false,
  external: [],
};
const BUILD_SETTING_NAMES = ["target", "conditions", "deps", "alias", "dev", "external"] as const;

function writeBuildSettingValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const pairs = Object.entries(value).map(
      ([key, item]) => `${JSON.stringify(key)}: ${JSON.stringify(item)}`,
    );
    return pairs.length ? `{ ${pairs.join(", ")} }` : "{}";
  }
  return JSON.stringify(value);
}

/**
 * Writes the `build` object of the `packages` entry that requests the build `wanted` where the
 * package has the build `other` now, such as `{ target: "node" }`. It holds each setting in
 * which the two builds differ. `undefined` when they differ in nothing that the options can set.
 */
function writeBuildSettingsToRequest(
  wanted: CdnBuildOptions,
  other: CdnBuildOptions,
): string | undefined {
  const settings: string[] = [];
  for (const name of BUILD_SETTING_NAMES) {
    if (JSON.stringify(wanted[name]) === JSON.stringify(other[name])) continue;
    const value = wanted[name] ?? BUILD_SETTINGS_OFF[name];
    if (value !== undefined) settings.push(`${name}: ${writeBuildSettingValue(value)}`);
  }
  return settings.length ? `{ ${settings.join(", ")} }` : undefined;
}

/**
 * Selects the build that the package must have everywhere to be in the bundle one time. A
 * build of another package names the file by path, and nothing can change that path. So when
 * one of the two comes from such a build, the package's own request must follow it. When the
 * plugin cannot know which build the user wants, it is the one that is not the CDN's default:
 * the user set it on purpose somewhere. The answer does not depend on which build came first.
 */
function selectBuildToRequestEverywhere(
  first: PackageBuildUse,
  second: PackageBuildUse,
): PackageBuildUse {
  if (first.namedByOtherPackage !== second.namedByOtherPackage) {
    return first.namedByOtherPackage ? first : second;
  }
  if (first.variant.defaultBuild !== second.variant.defaultBuild) {
    return first.variant.defaultBuild ? second : first;
  }
  return first.variant.key < second.variant.key ? first : second;
}

function reportSecondPackageBuild(
  context: CdnImportsContext,
  packageName: string,
  first: PackageBuildUse,
  second: PackageBuildUse,
): PackageResolveMessages {
  const wanted = selectBuildToRequestEverywhere(first, second);
  const other = wanted === first ? second : first;
  const build = writeBuildSettingsToRequest(wanted.variant.settings, other.variant.settings);
  const fix =
    build === undefined
      ? `To request one build everywhere, give ${packageName} the same "build" settings as the package that imports it, in the "packages" option.`
      : `To request one build everywhere, set packages: { ${JSON.stringify(packageName)}: { build: ${build} } } in the plugin options.`;
  const describeUse = (use: PackageBuildUse) =>
    `${describeCdnBuildVariant(use.variant)}, which ${use.requester.label} imports`;
  // The build that the entry requests comes last, so the text is the same in both orders.
  return writeDuplicateReport(
    context,
    "builds",
    packageName,
    `Two builds of one package are in the bundle: ${packageName}@${wanted.variant.version} ${describeUse(other)}, and ${describeUse(wanted)}. A package that keeps state, as React does for hooks, fails when it is loaded twice. A CDN build names the files of its dependencies itself, with its own build settings. ${fix} If you need both builds, set duplicates: "ignore" to turn this report off.`,
  );
}

/**
 * Reports the first file of a package that the bundle holds from two CDN builds, with both
 * builds in words, who imports each, and the `packages` entry that gives one build. It reports
 * once per package and build, and only for a shared package. Called when the bundle gets a
 * module of a build and when a package becomes shared, so that the report does not depend on
 * which of the two comes first.
 */
function reportTwoBuildsOfSharedPackage(
  context: CdnImportsContext,
  packageName: string,
): PackageResolveMessages {
  const { buildFileUses } = context.duplicatePackageReports;
  if (
    hasDuplicateReport(context, "builds", packageName) ||
    !isSharedPackage(context, packageName)
  ) {
    return {};
  }
  for (const [first, second] of buildFileUses.get(packageName)?.values() ?? []) {
    if (first && second) return reportSecondPackageBuild(context, packageName, first, second);
  }
  return {};
}

/** Finds who asked first for a module of a CDN build, by its module ID. */
export function findCdnBuildModuleRequester(
  context: CdnImportsContext,
  moduleId: string,
): PackageImporter | undefined {
  return context.duplicatePackageReports.buildModuleRequesters.get(moduleId);
}

/**
 * Records a module of a CDN build that enters the bundle: the module of a package request, or
 * a file that a build names by path. Reports once per package and build when the bundle then
 * holds the same file of a shared `name@version` from two builds, as `react.mjs` built for
 * es2022 and built for node. Different files of one build are normal, and a module that only
 * re-exports a build file holds no state.
 */
export function recordCdnBuildModule(
  context: CdnImportsContext,
  module: { url: URL; requester: PackageImporter; namedByOtherPackage: boolean },
): PackageResolveMessages {
  const { buildFileUses, buildModuleRequesters } = context.duplicatePackageReports;
  const { url, requester, namedByOtherPackage } = module;
  if (!buildModuleRequesters.has(url.href)) buildModuleRequesters.set(url.href, requester);

  const variant = findCdnProviderByUrl(url)?.readBuildFileVariant?.(url);
  if (!variant) return {};
  let files = buildFileUses.get(variant.name);
  if (!files) {
    files = new Map();
    buildFileUses.set(variant.name, files);
  }
  const fileKey = `${variant.version} ${variant.file}`;
  const uses = files.get(fileKey) ?? [];
  files.set(fileKey, uses);
  if (uses.some((use) => use.variant.key === variant.key)) return {};
  uses.push({ variant, requester, namedByOtherPackage });
  return reportTwoBuildsOfSharedPackage(context, variant.name);
}

/** Records that a package is shared, and reports it when the build already has two versions of it, or one of its files from two CDN builds. */
export function markSharedPackage(
  context: CdnImportsContext,
  packageName: string,
): PackageResolveMessages {
  const { sharedPackages } = context.duplicatePackageReports;
  if (sharedPackages.has(packageName)) return {};
  sharedPackages.add(packageName);
  return addPackageResolveMessages(
    {},
    reportTwoVersionsOfSharedPackage(context, packageName),
    reportTwoBuildsOfSharedPackage(context, packageName),
  );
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
  const [built] = uses.builds.values();
  const published = uses.published;
  if (!built || !published || hasDuplicateReport(context, "modes", name)) return {};
  // A require() of a shared package gets a CommonJS view of the build. So the usual cause of
  // this report is a require() of a package that is not shared.
  const cause =
    published.commonJs && !isSharedPackage(context, name)
      ? "A require() of a package that is not shared loads published files"
      : "The CDN build and the published files are two modules";
  // A build that names the file by path keeps that path whatever the mode of the named package
  // is. Only the published files of the naming package import the package by name.
  const naming = built.namedByBuildOf;
  const fix =
    naming === undefined
      ? `To load the published files everywhere, add packages: { ${JSON.stringify(name)}: { mode: "published" } } to the plugin options.`
      : `The CDN build of ${naming} names its file of ${name} by path. To load the published files everywhere, add packages: { ${JSON.stringify(name)}: { mode: "published" }, ${JSON.stringify(naming)}: { mode: "published" } } to the plugin options.`;
  return writeDuplicateReport(
    context,
    "modes",
    name,
    `Two modes of one package are in the bundle: ${key} as a CDN build, which ${describePackageModeUse(built)}, and as published files, which ${describePackageModeUse(published)}. ${cause}, so the bundle contains the package twice. ${fix}`,
  );
}

/**
 * Records the mode of a JavaScript request for `name@version`, and reports once per package and
 * build when the build has that version both as a CDN build and as published files.
 * `buildModuleId` is the module ID of the CDN build that the request resolves to, and
 * `undefined` for a request for published files. A `require()` that gets a CommonJS view of a
 * build is a request for that build. A build that failed, and whose module holds published
 * files in its place, counts as published files.
 */
export function recordJavaScriptPackageMode(
  context: CdnImportsContext,
  request: PackageRequest & { version: string; buildModuleId: string | undefined },
  importer: PackageImporter,
  namedByBuildOf?: string,
): PackageResolveMessages {
  const { buildModulesWithPublishedFiles } = context.duplicatePackageReports;
  const { name, version, buildModuleId } = request;
  const key = `${name}@${version}`;
  const uses = readPackageModeUses(context, key);
  const use: PackageModeUse = {
    importer,
    commonJs: isCommonJsImport(request.kind),
    ...(namedByBuildOf === undefined ? {} : { namedByBuildOf }),
  };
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
  // The first request for the build is now the first request for these published files. It is
  // a require() when a CommonJS view asked for the build.
  uses.published ??= uses.builds.get(buildModuleId) ?? { importer, commonJs: false };
  uses.builds.delete(buildModuleId);
  return reportTwoPackageModes(context, request.name, key, uses);
}
