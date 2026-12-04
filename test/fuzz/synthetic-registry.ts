import type { Arbitrary } from "fast-check";
import fc from "fast-check";
import semverCompare from "semver/functions/compare.js";
import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";
import semverPrerelease from "semver/functions/prerelease.js";
import semverMaxSatisfying from "semver/ranges/max-satisfying.js";

// A synthetic npm registry: packages, versions, dist-tags, manifests, and source files. It is
// generated from plain numbers and names, so that fast-check can shrink it, and then turned
// into a registry by `materializeRegistry`. Nothing here knows the plugin. The CDN model in
// `synthetic-cdn.ts` serves this registry, and the oracle in `resolver-oracle.ts` reads it.

/** The module format of a published file. A CommonJS file loads with `require()`, an ES module with `import`. */
export type FileFormat = "esm" | "cjs";

/** The three ways in which a source file names another module. */
export type FileImport =
  | {
      type: "relative";
      /** The specifier as the file writes it, such as `./lib/core` or `../lib/core.js`. */
      written: string;
      /** The file of the package that the specifier means, before a `browser` map replaces it. */
      target: string;
    }
  | {
      type: "hash";
      /** A `#name` specifier, which the `imports` field of the manifest maps. */
      written: string;
    }
  | {
      type: "package";
      /** The bare specifier as written: the name of a package, and maybe a subpath. */
      written: string;
      name: string;
      /** `""` or `"/feature"`. */
      subpath: string;
    };

/** One published source file of a package version. */
export interface SyntheticFile {
  /** The path in the package with its leading slash, such as `/lib/core.js`. */
  path: string;
  format: FileFormat;
  /** The number that this file adds to the result of the bundle. */
  value: number;
  /** Whether the file holds the state of the package. Each module that holds it is one instance. */
  holdsState: boolean;
  imports: FileImport[];
}

/** The manifest fields that a synthetic package uses. */
export interface SyntheticManifest {
  name: string;
  version: string;
  main?: string;
  module?: string;
  browser?: string | Record<string, string>;
  exports?: unknown;
  imports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/** One dependency of a package version: what its manifest declares, and how its files import it. */
export interface SyntheticDependency {
  name: string;
  /** The field that declares it; `undefined` for an import that the manifest does not declare. */
  field: "dependencies" | "peerDependencies" | "optionalDependencies" | undefined;
  /** The declared range, exact version, or tag; `undefined` when nothing is declared. */
  range: string | undefined;
  /** `""` or `"/feature"`. */
  subpath: string;
  /** The specifier in the files: the package name with the subpath, or a `#name` that the `imports` field maps to it. */
  written: string;
  /** Whether esm.sh wrote this dependency into its build as a build file path with an exact version, as it does for React in `react-dom`. */
  esmShNamesBuildFile: boolean;
}

/** One published version of a package. */
export interface SyntheticVersion {
  name: string;
  version: string;
  /** The position of this version in the publication order of the whole registry. */
  publishedAt: number;
  /**
   * The moment at which a CDN that writes exact versions into its builds made the build of this
   * version. The build names the newest version of each dependency that existed then.
   */
  builtAt: number;
  /**
   * Whether esm.unpkg.com has a stored build of this version that was made with no settings.
   * It keeps one build for each path, so it then ignores the settings of a request.
   */
  unpkgServesStoredBuild: boolean;
  manifest: SyntheticManifest;
  /** By path. */
  files: Map<string, SyntheticFile>;
  /** The `package.json` files of subdirectories, by path, such as `/feature/package.json`. */
  nestedManifests: Map<string, Record<string, unknown>>;
  dependencies: SyntheticDependency[];
}

/** One package of the registry. */
export interface SyntheticPackage {
  name: string;
  /** In publication order. */
  versions: SyntheticVersion[];
  distTags: Record<string, string>;
  /** Whether every version has the subpath `/feature`. */
  hasFeature: boolean;
}

/** The whole registry. */
export interface SyntheticRegistry {
  packages: SyntheticPackage[];
}

/** The custom export conditions that manifests and esbuild options draw from. */
export const CUSTOM_CONDITIONS = ["custom-a", "custom-b"] as const;

const ENTRY_SHAPES = [
  "legacy-main",
  "legacy-none",
  "legacy-main-module",
  "legacy-browser",
  "legacy-directory",
  "legacy-browser-map",
  "exports-string",
  "exports-import-require",
  "exports-sugar",
  "exports-platform",
  "exports-nested",
  "exports-custom",
  "exports-module",
] as const;
type EntryShape = (typeof ENTRY_SHAPES)[number];

const RANGE_STYLES = [
  "caret",
  "caret",
  "tilde",
  "exact",
  "gte",
  "x-major",
  "x-minor",
  "latest",
  "next",
  "two-majors",
] as const;
/** How a range is written from one version of the package that it names. */
export type RangeStyle = (typeof RANGE_STYLES)[number];

/** A shrinkable choice of a range style. */
export const rangeStyle: Arbitrary<RangeStyle> = fc.constantFrom(...RANGE_STYLES);

const rawDependency = fc.record({
  /** Which later package it names, modulo the number of later packages. */
  target: fc.nat({ max: 20 }),
  /** Which version of that package the range is written from, modulo its version count. */
  base: fc.nat({ max: 8 }),
  range: rangeStyle,
  field: fc.constantFrom(
    "dependencies" as const,
    "dependencies" as const,
    "peerDependencies" as const,
    "optionalDependencies" as const,
  ),
  subpath: fc.boolean(),
  viaImportsField: fc.boolean(),
  esmShNamesBuildFile: fc.boolean(),
});

const rawVersion = fc.record({
  bump: fc.constantFrom(
    "patch" as const,
    "minor" as const,
    "minor" as const,
    "major" as const,
    "prerelease" as const,
  ),
  shape: fc.constantFrom(...ENTRY_SHAPES),
  entryFormat: fc.constantFrom("esm" as const, "cjs" as const),
  coreFormat: fc.constantFrom("esm" as const, "cjs" as const),
  coreLayout: fc.constantFrom("js" as const, "typed" as const, "directory" as const),
  /** Whether relative imports omit the extension, or the `index.js` of a directory. */
  bareRelativeImports: fc.boolean(),
  /** Whether every second entry file writes its relative imports the other way, so that one file is imported with and without its extension. */
  mixedRelativeImports: fc.boolean(),
  /** A file for Node that the `browser` map replaces. */
  browserSwap: fc.boolean(),
  hashImport: fc.constantFrom("none" as const, "file" as const, "conditional" as const),
  featureLayout: fc.constantFrom("file" as const, "directory" as const, "package" as const),
  dependencies: fc.array(rawDependency, { maxLength: 3 }),
  /** How many of the newest publications of the registry the CDN had not seen when it made the build; `undefined` means a fresh build. */
  buildAge: fc.option(fc.nat({ max: 30 }), { nil: undefined }),
  /** Whether esm.unpkg.com has a stored build of this version, made with no settings, which it serves whatever a request asks for. */
  unpkgServesStoredBuild: fc.boolean(),
});

const rawPackage = fc.record({
  scoped: fc.boolean(),
  startMajor: fc.constantFrom(0, 1, 1, 2),
  hasNextTag: fc.boolean(),
  hasFeature: fc.boolean(),
  versions: fc.array(rawVersion, { minLength: 1, maxLength: 5 }),
});

/** The shrinkable description of a registry of 3 to 10 packages with 1 to 5 versions each. */
export const syntheticRegistry = fc.array(rawPackage, { minLength: 3, maxLength: 10 });

/** The value that `syntheticRegistry` generates. */
export type RawRegistry = typeof syntheticRegistry extends Arbitrary<infer Value> ? Value : never;
type RawPackage = RawRegistry[number];
type RawVersion = RawPackage["versions"][number];

const PACKAGE_LETTERS = "abcdefghij";

/** The name of the package at an index: `lib-a`, or `@fuzz/lib-a` when scoped. */
export function syntheticPackageName(index: number, scoped: boolean): string {
  return `${scoped ? "@fuzz/" : ""}lib-${PACKAGE_LETTERS[index] ?? String(index)}`;
}

/** Sorts versions from the lowest to the highest. */
export function sortVersions(versions: Iterable<string>): string[] {
  return [...versions].sort(semverCompare);
}

function isStableVersion(version: string): boolean {
  return semverPrerelease(version) === null;
}

/** Writes the version numbers of a package from its bumps, in publication order and all different. */
function writeVersionNumbers(raw: RawPackage): string[] {
  let major: number = raw.startMajor;
  let minor = raw.startMajor === 0 ? 1 : 0;
  let patch = 0;
  let prerelease = 0;
  return raw.versions.map(({ bump }, index) => {
    if (index === 0) return `${major}.${minor}.${patch}`;
    if (bump === "prerelease") {
      prerelease += 1;
      return `${major + 1}.0.0-beta.${prerelease}`;
    }
    if (bump === "major") [major, minor, patch, prerelease] = [major + 1, 0, 0, 0];
    else if (bump === "minor") [minor, patch] = [minor + 1, 0];
    else patch += 1;
    return `${major}.${minor}.${patch}`;
  });
}

/** The dist-tags of a package: `latest` is the highest stable version, and `next` the highest of all. */
function writeDistTags(versions: string[], hasNextTag: boolean): Record<string, string> {
  const sorted = sortVersions(versions);
  const highest = sorted.at(-1) ?? "0.0.0";
  const latest = sorted.filter(isStableVersion).at(-1) ?? highest;
  return hasNextTag ? { latest, next: highest } : { latest };
}

/** Writes a range in a style from one version, or the exact version when the style does not fit it. */
export function writeRange(
  style: RangeStyle,
  base: string,
  target: { versions: string[]; distTags: Record<string, string> },
): string {
  const stable = isStableVersion(base);
  const major = semverMajor(base);
  let range: string;
  if (style === "caret") range = `^${base}`;
  else if (style === "tilde") range = `~${base}`;
  else if (style === "gte") range = `>=${base}`;
  else if (style === "x-major") range = stable ? `${major}.x` : `^${base}`;
  else if (style === "x-minor") range = stable ? `${major}.${semverMinor(base)}.x` : `^${base}`;
  else if (style === "latest") range = "latest";
  else if (style === "next") range = target.distTags.next === undefined ? `^${base}` : "next";
  else if (style === "two-majors") {
    const other = target.versions.find(
      (version) => isStableVersion(version) && semverMajor(version) !== major,
    );
    range = other === undefined || !stable ? `^${base}` : `^${base} || ^${other}`;
  } else range = base;
  if (range in target.distTags) return range;
  // A range must be satisfiable inside the registry, as a published range is.
  return semverMaxSatisfying(target.versions, range) === null ? base : range;
}

function relativeSpecifier(fromFile: string, toFile: string, bare: boolean): string {
  const from = fromFile.split("/").slice(1, -1);
  const to = toFile.split("/").slice(1);
  let shared = 0;
  while (shared < from.length && shared < to.length - 1 && from[shared] === to[shared]) shared += 1;
  const up = from.length - shared;
  const path = [...Array.from({ length: up }, () => ".."), ...to.slice(shared)].join("/");
  let specifier = up === 0 ? `./${path}` : path;
  if (bare) {
    // "./lib/index.js" becomes "./lib", and "./lib/core.js" becomes "./lib/core".
    specifier = specifier.endsWith("/index.js")
      ? specifier.slice(0, -"/index.js".length)
      : specifier.replace(/\.[cm]?js$/u, "");
  }
  return specifier;
}

/** Whether an import that omits the extension finds a file: `import` tries `.js` and `.mjs`, `require()` tries `.js` and `.cjs`. */
function bareImportFindsFile(importer: FileFormat, target: string): boolean {
  if (target.endsWith(".mjs")) return importer === "esm";
  if (target.endsWith(".cjs")) return importer === "cjs";
  return true;
}

interface EntryLayout {
  /** The manifest fields that select the entry. */
  fields: Partial<SyntheticManifest>;
  /** The entry files with their formats. */
  entries: Array<{ path: string; format: FileFormat }>;
  /** Whether the manifest has an `exports` field, which then has to list the feature subpath. */
  exports: boolean;
}

function layoutEntry(shape: EntryShape, format: FileFormat, hasFeature: boolean): EntryLayout {
  const esm = (path: string) => ({ path, format: "esm" as const });
  const cjs = (path: string) => ({ path, format: "cjs" as const });
  switch (shape) {
    case "legacy-main":
      return {
        fields: { main: "./index.js" },
        entries: [{ path: "/index.js", format }],
        exports: false,
      };
    case "legacy-none":
      return { fields: {}, entries: [{ path: "/index.js", format }], exports: false };
    case "legacy-main-module":
      return {
        fields: { main: "./dist/index.cjs.js", module: "./dist/index.esm.js" },
        entries: [cjs("/dist/index.cjs.js"), esm("/dist/index.esm.js")],
        exports: false,
      };
    case "legacy-browser":
      return {
        fields: { main: "./index.js", browser: "./index.browser.js" },
        entries: [
          { path: "/index.js", format },
          { path: "/index.browser.js", format },
        ],
        exports: false,
      };
    case "legacy-directory":
      // "main" names a directory, whose index.js is the entry.
      return {
        fields: { main: "dist" },
        entries: [{ path: "/dist/index.js", format }],
        exports: false,
      };
    case "legacy-browser-map":
      return {
        fields: { main: "./index.js", browser: { "./index.js": "./index.browser.js" } },
        entries: [
          { path: "/index.js", format },
          { path: "/index.browser.js", format },
        ],
        exports: false,
      };
    case "exports-string":
      return {
        fields: { main: "./dist/index.mjs", exports: { ".": "./dist/index.mjs" } },
        entries: [esm("/dist/index.mjs")],
        exports: true,
      };
    case "exports-import-require":
      return {
        fields: {
          main: "./dist/index.cjs",
          exports: { ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" } },
        },
        entries: [esm("/dist/index.mjs"), cjs("/dist/index.cjs")],
        exports: true,
      };
    case "exports-sugar":
      // Conditions without a "." key. Such a map cannot list a subpath beside them.
      return hasFeature
        ? layoutEntry("exports-import-require", format, hasFeature)
        : {
            fields: { exports: { import: "./dist/index.mjs", require: "./dist/index.cjs" } },
            entries: [esm("/dist/index.mjs"), cjs("/dist/index.cjs")],
            exports: true,
          };
    case "exports-platform":
      return {
        fields: {
          exports: {
            ".": {
              browser: "./dist/index.browser.mjs",
              node: "./dist/index.node.mjs",
              default: "./dist/index.mjs",
            },
          },
        },
        entries: [
          esm("/dist/index.browser.mjs"),
          esm("/dist/index.node.mjs"),
          esm("/dist/index.mjs"),
        ],
        exports: true,
      };
    case "exports-nested":
      return {
        fields: {
          exports: {
            ".": {
              import: { browser: "./dist/index.browser.mjs", default: "./dist/index.mjs" },
              require: "./dist/index.cjs",
            },
          },
        },
        entries: [esm("/dist/index.browser.mjs"), esm("/dist/index.mjs"), cjs("/dist/index.cjs")],
        exports: true,
      };
    case "exports-custom":
      return {
        fields: {
          exports: {
            ".": {
              [CUSTOM_CONDITIONS[0]]: "./dist/index.custom.mjs",
              import: "./dist/index.mjs",
              default: "./dist/index.cjs",
            },
          },
        },
        entries: [esm("/dist/index.custom.mjs"), esm("/dist/index.mjs"), cjs("/dist/index.cjs")],
        exports: true,
      };
    case "exports-module":
      return {
        fields: {
          exports: {
            ".": {
              module: "./dist/index.module.mjs",
              import: "./dist/index.mjs",
              require: "./dist/index.cjs",
            },
          },
        },
        entries: [esm("/dist/index.module.mjs"), esm("/dist/index.mjs"), cjs("/dist/index.cjs")],
        exports: true,
      };
  }
}

interface VersionContext {
  name: string;
  version: string;
  publishedAt: number;
  hasFeature: boolean;
  /** The packages that this one can depend on: those behind it, so that dependencies form no cycle. */
  laterPackages: Array<{
    name: string;
    versions: string[];
    distTags: Record<string, string>;
    hasFeature: boolean;
  }>;
  /** How many versions the registry publishes in all. */
  publicationCount: number;
  /** Gives each file of the registry its own number. */
  nextValue: () => number;
}

function materializeDependencies(raw: RawVersion, context: VersionContext): SyntheticDependency[] {
  const dependencies: SyntheticDependency[] = [];
  for (const [index, rawDependency] of raw.dependencies.entries()) {
    const target =
      context.laterPackages[rawDependency.target % (context.laterPackages.length || 1)];
    if (!target || dependencies.some((dependency) => dependency.name === target.name)) continue;
    const base = target.versions[rawDependency.base % target.versions.length] ?? "0.0.0";
    const subpath = rawDependency.subpath && target.hasFeature ? "/feature" : "";
    dependencies.push({
      name: target.name,
      field: rawDependency.field,
      range: writeRange(rawDependency.range, base, target),
      subpath,
      written: rawDependency.viaImportsField ? `#dependency-${index}` : target.name + subpath,
      esmShNamesBuildFile: rawDependency.esmShNamesBuildFile,
    });
  }
  return dependencies;
}

function materializeVersion(raw: RawVersion, context: VersionContext): SyntheticVersion {
  const { name, version, hasFeature } = context;
  const dependencies = materializeDependencies(raw, context);
  const layout = layoutEntry(raw.shape, raw.entryFormat, hasFeature);
  const files = new Map<string, SyntheticFile>();
  const nestedManifests = new Map<string, Record<string, unknown>>();
  const browserMap: Record<string, string> = {};
  const importsField: Record<string, unknown> = {};
  const addFile = (path: string, format: FileFormat, imports: FileImport[], holdsState = false) => {
    files.set(path, { path, format, value: context.nextValue(), holdsState, imports });
  };
  const relativeImport = (
    from: { path: string; format: FileFormat },
    target: string,
    otherWay = false,
  ) => {
    const bare = raw.bareRelativeImports !== otherWay && bareImportFindsFile(from.format, target);
    return {
      type: "relative" as const,
      written: relativeSpecifier(from.path, target, bare),
      target,
    };
  };

  // The core holds the state of the package. Every entry imports it, so one version of the
  // package has one state as long as every entry is loaded as published files.
  const coreFormat = raw.coreFormat;
  const corePath =
    raw.coreLayout === "directory"
      ? "/lib/index.js"
      : raw.coreLayout === "typed"
        ? `/lib/core.${coreFormat === "esm" ? "mjs" : "cjs"}`
        : "/lib/core.js";
  const core = { path: corePath, format: coreFormat };
  const coreImports: FileImport[] = [];
  // A "browser" field that is a string leaves no room for a map.
  if (raw.browserSwap && typeof layout.fields.browser !== "string") {
    addFile("/lib/env.node.js", coreFormat, []);
    addFile("/lib/env.browser.js", coreFormat, []);
    browserMap["./lib/env.node.js"] = "./lib/env.browser.js";
    coreImports.push(relativeImport(core, "/lib/env.node.js"));
  }
  if (raw.hashImport !== "none") {
    addFile("/lib/internal.js", coreFormat, []);
    if (raw.hashImport === "conditional") {
      addFile("/lib/internal.browser.js", coreFormat, []);
      importsField["#internal"] = {
        browser: "./lib/internal.browser.js",
        default: "./lib/internal.js",
      };
    } else {
      importsField["#internal"] = "./lib/internal.js";
    }
    coreImports.push({ type: "hash", written: "#internal" });
  }
  addFile(core.path, coreFormat, coreImports, true);

  const dependencyImports: FileImport[] = dependencies.map((dependency) => ({
    type: "package",
    written: dependency.written,
    name: dependency.name,
    subpath: dependency.subpath,
  }));
  for (const dependency of dependencies) {
    if (dependency.written.startsWith("#")) {
      importsField[dependency.written] = dependency.name + dependency.subpath;
    }
  }
  for (const [index, entry] of layout.entries.entries()) {
    const otherWay = raw.mixedRelativeImports && index % 2 === 1;
    addFile(entry.path, entry.format, [
      relativeImport(entry, core.path, otherWay),
      ...dependencyImports,
    ]);
  }

  const manifest: SyntheticManifest = { name, version, ...layout.fields };
  if (typeof manifest.browser === "object") Object.assign(browserMap, manifest.browser);
  if (Object.keys(browserMap).length > 0) manifest.browser = browserMap;

  if (hasFeature) {
    // A leaf of its own: it does not import the core, so a build of it holds no state.
    const [firstDependency] = dependencyImports;
    const featureImports = firstDependency ? [firstDependency] : [];
    if (layout.exports) {
      addFile("/dist/feature.mjs", "esm", featureImports);
      addFile("/dist/feature.cjs", "cjs", featureImports);
      (manifest.exports as Record<string, unknown>)["./feature"] = {
        import: "./dist/feature.mjs",
        require: "./dist/feature.cjs",
      };
    } else if (raw.featureLayout === "file") {
      addFile("/feature.js", raw.entryFormat, featureImports);
    } else if (raw.featureLayout === "directory") {
      addFile("/feature/index.js", raw.entryFormat, featureImports);
    } else {
      // A directory with its own package.json, as rxjs/operators has.
      addFile("/feature/main.js", raw.entryFormat, featureImports);
      nestedManifests.set("/feature/package.json", { main: "./main.js" });
    }
  }

  if (Object.keys(importsField).length > 0) manifest.imports = importsField;
  for (const dependency of dependencies) {
    if (dependency.field === undefined || dependency.range === undefined) continue;
    manifest[dependency.field] = {
      ...manifest[dependency.field],
      [dependency.name]: dependency.range,
    };
  }

  const builtAt =
    raw.buildAge === undefined
      ? context.publicationCount
      : Math.max(context.publishedAt, context.publicationCount - 1 - raw.buildAge);
  return {
    name,
    version,
    publishedAt: context.publishedAt,
    builtAt,
    unpkgServesStoredBuild: raw.unpkgServesStoredBuild,
    manifest,
    files,
    nestedManifests,
    dependencies,
  };
}

/** Turns the generated description into a registry: names, version numbers, dist-tags, manifests, and files. */
export function materializeRegistry(raw: RawRegistry): SyntheticRegistry {
  const outlines = raw.map((rawPackage, index) => {
    const versions = writeVersionNumbers(rawPackage);
    return {
      name: syntheticPackageName(index, rawPackage.scoped),
      versions,
      distTags: writeDistTags(versions, rawPackage.hasNextTag),
      hasFeature: rawPackage.hasFeature,
    };
  });
  const publicationCount = raw.reduce((count, { versions }) => count + versions.length, 0);
  let value = 0;
  const nextValue = () => {
    value += 1;
    return value;
  };
  // Versions are published round robin: the first version of each package, then the second.
  const publishedAt = new Map<string, number>();
  let moment = 0;
  for (let round = 0; round < 5; round += 1) {
    for (const outline of outlines) {
      const version = outline.versions[round];
      if (version === undefined) continue;
      publishedAt.set(`${outline.name}@${version}`, moment);
      moment += 1;
    }
  }

  const packages = raw.map((rawPackage, index): SyntheticPackage => {
    const outline = outlines[index];
    if (!outline) throw new Error(`Missing package outline ${index}`);
    const versions = rawPackage.versions.map((rawVersion, versionIndex) => {
      const version = outline.versions[versionIndex] ?? "0.0.0";
      return materializeVersion(rawVersion, {
        name: outline.name,
        version,
        publishedAt: publishedAt.get(`${outline.name}@${version}`) ?? 0,
        hasFeature: outline.hasFeature,
        laterPackages: outlines.slice(index + 1),
        publicationCount,
        nextValue,
      });
    });
    return {
      name: outline.name,
      versions,
      distTags: outline.distTags,
      hasFeature: outline.hasFeature,
    };
  });
  return { packages };
}

/** Finds a package of the registry by name. */
export function findPackage(
  registry: SyntheticRegistry,
  name: string,
): SyntheticPackage | undefined {
  return registry.packages.find((candidate) => candidate.name === name);
}

/** Finds one exact version of a package. */
export function findVersion(
  registry: SyntheticRegistry,
  name: string,
  version: string,
): SyntheticVersion | undefined {
  return findPackage(registry, name)?.versions.find((candidate) => candidate.version === version);
}

/** Tests for one published version, as opposed to a tag or a range. */
export function isExactVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version);
}

/**
 * Answers what a tag, a range, or an exact version means, as npm does: a dist-tag by name, an
 * exact version if it is published, and otherwise the highest version that satisfies the range.
 * `before` limits the answer to versions that were published before that moment, which is how a
 * CDN build gets a version that is older than the newest one.
 */
export function resolveRegistryVersion(
  registry: SyntheticRegistry,
  name: string,
  requested: string,
  before = Number.POSITIVE_INFINITY,
): string | undefined {
  const found = findPackage(registry, name);
  if (!found) return undefined;
  const published = found.versions.filter(({ publishedAt }) => publishedAt < before);
  const versions = published.map(({ version }) => version);
  if (requested === "latest" || requested === "next") {
    const tagged = found.distTags[requested];
    if (tagged === undefined) return undefined;
    if (versions.includes(tagged)) return tagged;
    if (versions.length === 0) return undefined;
    // The tag as it was at that moment.
    return writeDistTags(versions, requested === "next")[requested];
  }
  if (isExactVersion(requested)) return versions.includes(requested) ? requested : undefined;
  return semverMaxSatisfying(versions, requested) ?? undefined;
}

/**
 * The model of how npm and a bundler select a file from a manifest. It is written from the
 * Node.js documentation of `exports` and `imports`, and shares no code with the plugin.
 */
export interface ResolutionSettings {
  /** `true` for `require()`, `false` for `import` and `import()`. */
  commonJs: boolean;
  platform: "browser" | "node" | "neutral";
  /** The custom conditions; `undefined` when none are configured, which keeps the `module` condition active. */
  conditions: readonly string[] | undefined;
}

function activeConditions(settings: ResolutionSettings): Set<string> {
  const conditions = new Set<string>([settings.commonJs ? "require" : "import"]);
  if (settings.platform !== "neutral") {
    conditions.add(settings.platform);
    // esbuild adds "module" only when no custom conditions are configured.
    if (settings.conditions === undefined) conditions.add("module");
  }
  for (const condition of settings.conditions ?? []) conditions.add(condition);
  return conditions;
}

/** Walks a conditional target: the first key that is active, in the order of the object, wins. */
function selectConditionalTarget(target: unknown, conditions: Set<string>): string | undefined {
  if (typeof target === "string") return target;
  if (typeof target !== "object" || target === null) return undefined;
  for (const [condition, nested] of Object.entries(target)) {
    if (condition !== "default" && !conditions.has(condition)) continue;
    const selected = selectConditionalTarget(nested, conditions);
    if (selected !== undefined) return selected;
  }
  return undefined;
}

/** Reads the `browser` map replacement for a file of the package, by its path with or without the extension. */
export function readBrowserMapReplacement(
  manifest: SyntheticManifest,
  path: string,
): string | undefined {
  if (typeof manifest.browser !== "object") return undefined;
  for (const candidate of [path, `${path}.js`, `${path}/index.js`]) {
    const replacement = manifest.browser[`.${candidate}`];
    if (replacement !== undefined) return replacement.slice(1);
  }
  return undefined;
}

/** The extensions that an import without one tries, in order. */
export function probeExtensions(commonJs: boolean): string[] {
  return commonJs ? [".js", ".json", ".node", ".cjs"] : [".js", ".mjs", ".json"];
}

/**
 * Finds the published file that a path of a package means: the `browser` map on the browser
 * platform, then the file itself, then the extensions that Node.js tries, then the entry of a
 * directory with its own `package.json`, then the `index` of the directory. `undefined` means
 * that no such file is published.
 */
export function findPublishedFile(
  version: SyntheticVersion,
  path: string,
  settings: ResolutionSettings,
): string | undefined {
  let target = path.replace(/\/$/u, "");
  if (settings.platform === "browser") {
    target = readBrowserMapReplacement(version.manifest, target) ?? target;
  }
  if (version.files.has(target)) return target;
  const extensions = probeExtensions(settings.commonJs);
  for (const extension of extensions) {
    if (version.files.has(target + extension)) return target + extension;
  }
  const nested = version.nestedManifests.get(`${target}/package.json`);
  if (nested && typeof nested.main === "string") {
    const main = `${target}/${nested.main.replace(/^\.\//u, "")}`;
    if (version.files.has(main)) return main;
  }
  for (const extension of extensions) {
    if (version.files.has(`${target}/index${extension}`)) return `${target}/index${extension}`;
  }
  return undefined;
}

/**
 * Selects the published file for an import of the package or of a subpath of it: from
 * `exports` when the manifest has it, and otherwise from the legacy fields, which a browser
 * build reads as `browser`, `module`, `main`, a `require()` in a browser build as `browser`,
 * `main`, `module`, and any other build as `main`, `module`. `undefined` means that the
 * manifest gives this import no file.
 */
export function selectPublishedEntry(
  version: SyntheticVersion,
  subpath: string,
  settings: ResolutionSettings,
): string | undefined {
  const { manifest } = version;
  if (manifest.exports !== undefined) {
    const exports =
      typeof manifest.exports === "object" &&
      manifest.exports !== null &&
      Object.keys(manifest.exports).every((key) => key.startsWith("."))
        ? (manifest.exports as Record<string, unknown>)
        : { ".": manifest.exports };
    const target = selectConditionalTarget(exports[`.${subpath}`], activeConditions(settings));
    // An "exports" target is a complete path: no extension is added, and no map is applied.
    return target === undefined ? undefined : target.slice(1);
  }
  if (subpath !== "") return findPublishedFile(version, subpath, settings);
  const fields =
    settings.platform === "browser"
      ? settings.commonJs
        ? (["browser", "main", "module"] as const)
        : (["browser", "module", "main"] as const)
      : (["main", "module"] as const);
  for (const field of fields) {
    const value = manifest[field];
    if (typeof value === "string") {
      return findPublishedFile(version, `/${value.replace(/^\.?\/+/u, "")}`, settings);
    }
  }
  return findPublishedFile(version, "/index", settings);
}

/** What a `#name` import of a package means: a file of the package, or a bare specifier of another package. */
export function selectHashImport(
  version: SyntheticVersion,
  specifier: string,
  settings: ResolutionSettings,
): { file: string } | { specifier: string } | undefined {
  const target = selectConditionalTarget(
    version.manifest.imports?.[specifier],
    activeConditions(settings),
  );
  if (target === undefined) return undefined;
  return target.startsWith("./") ? { file: target.slice(1) } : { specifier: target };
}

/**
 * The label that a module writes into the trace of the bundle: the package, how it was served,
 * the file, and `state` when the module holds the state of the package. A bundle has one
 * instance of a package for each label with `state` in its trace.
 */
export function moduleLabel(
  version: SyntheticVersion,
  served: string,
  file: string,
  holdsState: boolean,
): string {
  return `${version.name}@${version.version}|${served}|${file}${holdsState ? "|state" : ""}`;
}

/** The name of the global list to which each module of a bundle adds its label when it runs. */
export const TRACE_GLOBAL = "__cdnFuzzTrace";

/**
 * Writes the source of a module from its label, its own number, and its imports. The module
 * exports `info`: its label and the sum of its number and the totals of all that it imports.
 * When it runs, it adds its label to the trace, so the trace has one entry for each module
 * instance in the bundle.
 */
export function renderModule(
  format: FileFormat,
  label: string,
  value: number,
  specifiers: readonly string[],
): string {
  const lines = specifiers.map((specifier, index) =>
    format === "esm"
      ? `import * as $${index} from ${JSON.stringify(specifier)};`
      : `const $${index} = require(${JSON.stringify(specifier)});`,
  );
  const total = [String(value), ...specifiers.map((_, index) => `$${index}.info.total`)].join(
    " + ",
  );
  lines.push(
    `const info = { label: ${JSON.stringify(label)}, total: ${total} };`,
    `(globalThis.${TRACE_GLOBAL} ??= []).push(info.label);`,
    format === "esm" ? "export { info };\nexport default info;" : "exports.info = info;",
  );
  return `${lines.join("\n")}\n`;
}

/** Writes the source of one published file, as every CDN serves it. */
export function renderPublishedFile(version: SyntheticVersion, file: SyntheticFile): string {
  return renderModule(
    file.format,
    moduleLabel(version, "published", file.path, file.holdsState),
    file.value,
    file.imports.map((fileImport) => fileImport.written),
  );
}

/**
 * Publishes one more version of a package: a copy of its `latest` version with the next minor
 * version number, which becomes the new `latest`. The versions that the registry already has
 * do not change, and a CDN build that was made before does not name the new version.
 */
export function publishNextVersion(registry: SyntheticRegistry, name: string): SyntheticRegistry {
  const moments = registry.packages.flatMap(({ versions }) =>
    versions.flatMap(({ publishedAt, builtAt }) => [publishedAt, builtAt]),
  );
  const publishedAt = Math.max(...moments) + 1;
  return {
    packages: registry.packages.map((found) => {
      const latest = found.versions.find(({ version }) => version === found.distTags.latest);
      if (found.name !== name || !latest) return found;
      const highest = sortVersions(found.versions.map(({ version }) => version)).at(-1) ?? "0.0.0";
      const version = `${semverMajor(highest)}.${semverMinor(highest) + 1}.0`;
      const files = new Map(
        [...latest.files].map(([path, file]) => [path, { ...file, value: file.value + 1000 }]),
      );
      const published: SyntheticVersion = {
        ...latest,
        version,
        publishedAt,
        builtAt: publishedAt,
        manifest: { ...latest.manifest, version },
        files,
      };
      const distTags: Record<string, string> = { ...found.distTags, latest: version };
      if (found.distTags.next === highest) distTags.next = version;
      return { ...found, versions: [...found.versions, published], distTags };
    }),
  };
}
