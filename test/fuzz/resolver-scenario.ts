import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";

import type { BuildContext, BuildFailure, BuildOptions, Message, Metafile } from "esbuild";
import { build, context } from "esbuild";
import type { Arbitrary } from "fast-check";
import fc from "fast-check";
import { afterAll, beforeAll } from "vitest";

import type {
  CdnBuildOptions,
  Options,
  PackageMode,
  PackageResolveOverride,
  PackageResolveRequest,
} from "../../src/index";
import { CDNImports } from "../../src/index";
import type {
  CdnFaults,
  CdnRequestRecord,
  SyntheticCdnName,
  SyntheticCdnServer,
} from "./synthetic-cdn";
import { noCdnFaults } from "./synthetic-cdn";
import type { RangeStyle, SyntheticPackage, SyntheticRegistry } from "./synthetic-registry";
import {
  CUSTOM_CONDITIONS,
  materializeRegistry,
  rangeStyle,
  syntheticRegistry,
  TRACE_GLOBAL,
  writeRange,
} from "./synthetic-registry";

// A scenario is everything that one build reads: a registry, the plugin options, the files of
// the user, the `package.json` of the project, and esbuild's own options. It is generated as
// plain data, so that fast-check can shrink it and print it, and `materializeScenario` turns it
// into the registry and the options. `buildScenario` runs the real esbuild with the real plugin.

const cdnName = fc.constantFrom("esm" as const, "jsdelivr" as const, "unpkg" as const);
const packageMode = fc.constantFrom(
  "auto" as const,
  "auto" as const,
  "cdn-build" as const,
  "published" as const,
);
// Half of the scenarios leave an option out, so that the defaults of the plugin are tested as
// often as a set option. fast-check gives the value the weight `freq - 1`, beside 1 for none.
const optional = <Value>(arbitrary: Arbitrary<Value>) =>
  fc.option(arbitrary, { nil: undefined, freq: 2 });

/** A choice of one version of one package, by indexes that wrap around. */
const versionChoice = { target: fc.nat({ max: 20 }), base: fc.nat({ max: 8 }) };

const rawBuildSettings = fc.record({
  target: optional(fc.constantFrom("es2020", "es2022", "esnext", "node")),
  conditions: optional(fc.subarray([...CUSTOM_CONDITIONS], { minLength: 1 })),
  deps: fc.array(fc.record(versionChoice), { maxLength: 1 }),
});

const rawUserImport = fc.record({
  ...versionChoice,
  /** The version in the specifier: none, an exact version, a range, or a tag. */
  written: fc.constantFrom(
    "none" as const,
    "none" as const,
    "exact" as const,
    "range" as const,
    "tag" as const,
  ),
  range: rangeStyle,
  kind: fc.constantFrom(
    "import" as const,
    "import" as const,
    "require" as const,
    "dynamic" as const,
  ),
  subpath: fc.boolean(),
  /** The entry file, or a second file that the entry imports. */
  inSecondFile: fc.boolean(),
});

const rawProjectDependency = fc.record({
  ...versionChoice,
  range: rangeStyle,
  field: fc.constantFrom(
    "dependencies" as const,
    "devDependencies" as const,
    "optionalDependencies" as const,
    "peerDependencies" as const,
  ),
  /** A range that no CDN can resolve, which counts as not declared. */
  unresolvable: fc.constantFrom(undefined, undefined, undefined, "*", "workspace:^"),
});

const rawPin = fc.record({
  ...versionChoice,
  style: fc.constantFrom("exact" as const, "exact" as const, "range" as const, "tag" as const),
  range: rangeStyle,
});

const rawPackageSettings = fc.record({
  /** The key: the name of a package, or a pattern that matches its scope, every unscoped package, or every package. */
  key: fc.constantFrom(
    "name" as const,
    "name" as const,
    "scope" as const,
    "unscoped" as const,
    "all" as const,
  ),
  target: fc.nat({ max: 20 }),
  cdn: optional(cdnName),
  mode: optional(packageMode),
  build: optional(rawBuildSettings),
});

const rawHook = fc.record({
  /**
   * `nothing` returns nothing. `version` returns a version for one package. `mode` returns a
   * mode for one package. `version-for-importer` returns a version for one package when one
   * other package imports it, so it looks at the importer.
   */
  kind: fc.constantFrom(
    "nothing" as const,
    "version" as const,
    "mode" as const,
    "version-for-importer" as const,
  ),
  ...versionChoice,
  style: fc.constantFrom("exact" as const, "range" as const, "tag" as const),
  range: rangeStyle,
  mode: fc.constantFrom("auto" as const, "cdn-build" as const, "published" as const),
  importer: fc.nat({ max: 20 }),
});

/** The shrinkable description of one scenario. */
export const resolverScenario = fc.record({
  registry: syntheticRegistry,
  cdn: cdnName,
  mode: packageMode,
  build: optional(rawBuildSettings),
  versions: fc.array(rawPin, { maxLength: 2 }),
  packages: fc.array(rawPackageSettings, { maxLength: 2 }),
  hook: optional(rawHook),
  duplicates: fc.constantFrom("warn" as const, "error" as const, "ignore" as const),
  platform: fc.constantFrom(
    "browser" as const,
    "browser" as const,
    "node" as const,
    "neutral" as const,
  ),
  conditions: optional(fc.subarray([...CUSTOM_CONDITIONS], { minLength: 1 })),
  imports: fc.array(rawUserImport, { minLength: 1, maxLength: 5 }),
  /** `file` writes the dependencies below, `empty` writes `{}`, and `off` writes them and sets `packageJson: false`. */
  packageJson: fc.constantFrom("file" as const, "file" as const, "empty" as const, "off" as const),
  projectDependencies: fc.array(rawProjectDependency, { maxLength: 3 }),
});

const rarely = <Value>(arbitrary: Arbitrary<Value>) =>
  fc.oneof({ weight: 9, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary });

/** The shrinkable description of what goes wrong on the CDNs. Most scenarios have no fault, and few have more than one. */
export const scenarioFaults = fc.record({
  /** The CDNs give no exact version for a tag or range of one package. */
  unreadableManifest: rarely(
    fc.record({
      target: fc.nat({ max: 20 }),
      kind: fc.constantFrom("not-found" as const, "no-version" as const),
    }),
  ),
  /** The CDNs cannot build one version of one package. Status 500 is rare, because the plugin tries it three times. */
  failedBuild: rarely(
    fc.record({
      ...versionChoice,
      kind: fc.constantFrom(
        "stub" as const,
        "stub" as const,
        "not-found" as const,
        "not-found" as const,
        "not-found" as const,
        "error" as const,
      ),
    }),
  ),
  /** The first request for one package answers 503. */
  overloadedOnce: rarely(fc.nat({ max: 20 })),
});

/** The value that `scenarioFaults` generates. */
export type RawFaults = typeof scenarioFaults extends Arbitrary<infer Value> ? Value : never;

/** Turns generated faults into the faults of the CDN model for one registry. */
export function materializeFaults(registry: SyntheticRegistry, raw: RawFaults): CdnFaults {
  const faults = noCdnFaults();
  if (raw.unreadableManifest) {
    const { name } = choosePackage(registry, raw.unreadableManifest.target);
    faults.unreadableManifests.set(name, raw.unreadableManifest.kind);
  }
  if (raw.failedBuild) {
    const found = choosePackage(registry, raw.failedBuild.target);
    const version = chooseVersion(found, raw.failedBuild.base);
    faults.failedBuilds.set(`${found.name}@${version}`, raw.failedBuild.kind);
  }
  if (raw.overloadedOnce !== undefined) {
    faults.overloadedOnce.add(choosePackage(registry, raw.overloadedOnce).name);
  }
  return faults;
}

/** Describes faults for a failure message. */
export function describeFaults(faults: CdnFaults): string {
  return JSON.stringify({
    failedBuilds: [...faults.failedBuilds],
    unreadableManifests: [...faults.unreadableManifests],
    overloadedOnce: [...faults.overloadedOnce],
  });
}

/** The value that `resolverScenario` generates. */
export type RawScenario = typeof resolverScenario extends Arbitrary<infer Value> ? Value : never;
type RawBuildSettings = NonNullable<RawScenario["build"]>;

/** How the `resolvePackage` hook of a scenario answers, as data. */
export type ScenarioHook =
  | { kind: "nothing" }
  | { kind: "version"; package: string; version: string }
  | { kind: "mode"; package: string; mode: PackageMode }
  | { kind: "version-for-importer"; package: string; version: string; importer: string };

/** One import of a package in a file of the user. */
export interface UserImport {
  /** The file that holds the import: `entry.js` or `second.js`. */
  file: string;
  /** The specifier as written, such as `lib-a@^1.2.0/feature`. */
  specifier: string;
  name: string;
  /** The version in the specifier; `undefined` when it has none. */
  written: string | undefined;
  /** `""` or `"/feature"`. */
  subpath: string;
  kind: "import" | "require" | "dynamic";
}

/** The plugin options of a scenario without the hook, as JSON. */
export interface ScenarioOptions {
  cdn: SyntheticCdnName;
  mode: PackageMode;
  build?: CdnBuildOptions;
  versions: Record<string, string>;
  packages: Record<string, { cdn?: SyntheticCdnName; mode?: PackageMode; build?: CdnBuildOptions }>;
  duplicates: "warn" | "error" | "ignore";
  packageJson: boolean;
}

/** One scenario, ready to build. */
export interface ResolverScenario {
  registry: SyntheticRegistry;
  options: ScenarioOptions;
  hook: ScenarioHook | undefined;
  platform: "browser" | "node" | "neutral";
  /** esbuild's `conditions` option; `undefined` when it is not set. */
  conditions: string[] | undefined;
  imports: UserImport[];
  /** The `package.json` of the project as an object. */
  projectPackageJson: Record<string, Record<string, string>>;
  /** The files of the project by path: the two source files and `package.json`. */
  files: Record<string, string>;
}

function choosePackage(registry: SyntheticRegistry, target: number): SyntheticPackage {
  const chosen = registry.packages[target % registry.packages.length];
  if (!chosen) throw new Error("The registry has no packages");
  return chosen;
}

function chooseVersion(found: SyntheticPackage, base: number): string {
  return found.versions[base % found.versions.length]?.version ?? "0.0.0";
}

function describeTarget(found: SyntheticPackage) {
  return { versions: found.versions.map(({ version }) => version), distTags: found.distTags };
}

/** Writes a version, a range, or a tag for a package, in a form that an import specifier can hold. */
function writeRequestedVersion(
  found: SyntheticPackage,
  base: number,
  style: "exact" | "range" | "tag",
  range: RangeStyle,
): string {
  const version = chooseVersion(found, base);
  if (style === "exact") return version;
  if (style === "tag")
    return found.distTags.next !== undefined && base % 2 === 1 ? "next" : "latest";
  // A specifier and an option value hold no space, so no range of two alternatives.
  return writeRange(range === "two-majors" ? "caret" : range, version, describeTarget(found));
}

function materializeBuildSettings(
  registry: SyntheticRegistry,
  raw: RawBuildSettings,
): CdnBuildOptions | undefined {
  const settings: CdnBuildOptions = {};
  if (raw.target !== undefined) settings.target = raw.target;
  if (raw.conditions !== undefined) settings.conditions = raw.conditions;
  if (raw.deps.length > 0) {
    settings.deps = raw.deps.map(({ target, base }) => {
      const found = choosePackage(registry, target);
      return `${found.name}@${chooseVersion(found, base)}`;
    });
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function renderUserFile(imports: UserImport[], importsSecondFile: boolean): string {
  const lines: string[] = [];
  const dynamic: string[] = [];
  for (const [index, userImport] of imports.entries()) {
    const specifier = JSON.stringify(userImport.specifier);
    if (userImport.kind === "import") lines.push(`import * as $${index} from ${specifier};`);
    else if (userImport.kind === "require") lines.push(`const $${index} = require(${specifier});`);
    else dynamic.push(`  const $${index} = await import(${specifier});`);
  }
  if (importsSecondFile) lines.push('import { run as runSecondFile } from "./second.js";');
  const totals = imports.map((_, index) => `$${index}.info.total`);
  const labels = imports.map((_, index) => `$${index}.info.label`);
  lines.push(
    "export async function run() {",
    ...dynamic,
    `  const result = { total: ${["0", ...totals].join(" + ")}, labels: [${labels.join(", ")}] };`,
  );
  if (importsSecondFile) {
    lines.push(
      "  const second = await runSecondFile();",
      "  result.total += second.total;",
      "  result.labels.push(...second.labels);",
    );
  }
  lines.push(`  result.trace = globalThis.${TRACE_GLOBAL} ?? [];`, "  return result;", "}");
  return `${lines.join("\n")}\n`;
}

/** Turns a generated description into a scenario. It keeps only options that the plugin accepts. */
export function materializeScenario(raw: RawScenario): ResolverScenario {
  const registry = materializeRegistry(raw.registry);

  const imports = raw.imports.map((rawImport): UserImport => {
    const found = choosePackage(registry, rawImport.target);
    const written =
      rawImport.written === "none"
        ? undefined
        : writeRequestedVersion(found, rawImport.base, rawImport.written, rawImport.range);
    const subpath = rawImport.subpath && found.hasFeature ? "/feature" : "";
    return {
      file: rawImport.inSecondFile ? "second.js" : "entry.js",
      specifier: found.name + (written === undefined ? "" : `@${written}`) + subpath,
      name: found.name,
      written,
      subpath,
      kind: rawImport.kind,
    };
  });

  const versions: Record<string, string> = {};
  for (const pin of raw.versions) {
    const found = choosePackage(registry, pin.target);
    versions[found.name] = writeRequestedVersion(found, pin.base, pin.style, pin.range);
  }

  // jsDelivr builds take no settings, and the plugin rejects `build` for a package on jsDelivr.
  const build =
    raw.build && raw.cdn !== "jsdelivr" ? materializeBuildSettings(registry, raw.build) : undefined;
  const packages: ScenarioOptions["packages"] = {};
  for (const rawSettings of raw.packages) {
    const found = choosePackage(registry, rawSettings.target);
    const key = {
      name: found.name,
      scope: "@fuzz/*",
      unscoped: "lib-*",
      all: "*",
    }[rawSettings.key];
    const settings: ScenarioOptions["packages"][string] = {};
    if (rawSettings.cdn !== undefined) settings.cdn = rawSettings.cdn;
    if (rawSettings.mode !== undefined) settings.mode = rawSettings.mode;
    const packageBuild =
      rawSettings.build && (rawSettings.cdn ?? raw.cdn) !== "jsdelivr"
        ? materializeBuildSettings(registry, rawSettings.build)
        : undefined;
    if (packageBuild) settings.build = packageBuild;
    packages[key] = settings;
  }

  let hook: ScenarioHook | undefined;
  if (raw.hook) {
    const found = choosePackage(registry, raw.hook.target);
    const version = writeRequestedVersion(found, raw.hook.base, raw.hook.style, raw.hook.range);
    if (raw.hook.kind === "nothing") hook = { kind: "nothing" };
    else if (raw.hook.kind === "version") hook = { kind: "version", package: found.name, version };
    else if (raw.hook.kind === "mode")
      hook = { kind: "mode", package: found.name, mode: raw.hook.mode };
    else {
      const importer = choosePackage(registry, raw.hook.importer).name;
      hook = { kind: "version-for-importer", package: found.name, version, importer };
    }
  }

  const projectPackageJson: Record<string, Record<string, string>> = {};
  if (raw.packageJson !== "empty") {
    for (const dependency of raw.projectDependencies) {
      const found = choosePackage(registry, dependency.target);
      const range =
        dependency.unresolvable ??
        writeRange(dependency.range, chooseVersion(found, dependency.base), describeTarget(found));
      projectPackageJson[dependency.field] = {
        ...projectPackageJson[dependency.field],
        [found.name]: range,
      };
    }
  }

  const inEntry = imports.filter(({ file }) => file === "entry.js");
  const inSecond = imports.filter(({ file }) => file === "second.js");
  const files: Record<string, string> = {
    "entry.js": renderUserFile(inEntry, inSecond.length > 0),
    "package.json": `${JSON.stringify(projectPackageJson, null, 2)}\n`,
  };
  if (inSecond.length > 0) files["second.js"] = renderUserFile(inSecond, false);

  return {
    registry,
    options: {
      cdn: raw.cdn,
      mode: raw.mode,
      ...(build ? { build } : {}),
      versions,
      packages,
      duplicates: raw.duplicates,
      packageJson: raw.packageJson !== "off",
    },
    hook,
    platform: raw.platform,
    conditions: raw.conditions,
    imports,
    projectPackageJson,
    files,
  };
}

/** Makes the `resolvePackage` function of a scenario from its description. */
export function createScenarioHook(
  hook: ScenarioHook,
): (request: PackageResolveRequest) => PackageResolveOverride | undefined {
  return (request) => {
    if (hook.kind === "nothing" || request.name !== hook.package) return undefined;
    if (hook.kind === "version") return { version: hook.version };
    if (hook.kind === "mode") return { mode: hook.mode };
    const { importer } = request;
    return importer.type === "cdn-module" && importer.package?.name === hook.importer
      ? { version: hook.version }
      : undefined;
  };
}

/** Writes the plugin options of a scenario. `changes` replaces single options, as a property needs it. */
export function createPluginOptions(scenario: ResolverScenario, changes: Options = {}): Options {
  return {
    ...scenario.options,
    ...(scenario.hook ? { resolvePackage: createScenarioHook(scenario.hook) } : {}),
    ...changes,
  };
}

/** What the bundle of a scenario returns when it runs. */
export interface BundleResult {
  /** The sum of the numbers of every module that the files of the user reach, with a module counted once for each import of it. */
  total: number;
  /** For each import of the user, in the order of `ResolverScenario.imports` by file: the label of the module that it got. */
  labels: string[];
  /** The label of each module instance in the bundle, in the order in which they ran. */
  trace: string[];
}

/** The outcome of one build of a scenario. */
export interface ScenarioBuild {
  /** Whether esbuild finished without an error. */
  ok: boolean;
  errors: Message[];
  warnings: Message[];
  /** Absent when the build failed. */
  metafile?: Metafile;
  /** The text of the bundle; absent when the build failed. */
  output?: string;
  /** Every request that reached the CDN model during this build. */
  requests: CdnRequestRecord[];
  /** Promise rejections that nothing handled while the build ran. */
  unhandledRejections: unknown[];
}

/** A directory for the files of scenarios, which exists for the time of one test file. */
export interface FuzzWorkspace {
  /** Writes the files of a scenario into a new directory and returns its path. */
  create(files: Record<string, string>): Promise<string>;
  /** Removes a directory that `create` returned. */
  remove(directory: string): Promise<void>;
}

/** Creates the directory for the scenarios of one test file, and removes it when the file is done. */
export function useFuzzWorkspace(): FuzzWorkspace {
  let root: string | undefined;
  let count = 0;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "cdn-imports-resolver-fuzz-"));
  });
  afterAll(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });
  return {
    async create(files) {
      if (root === undefined) throw new Error("The workspace is not created yet");
      count += 1;
      const directory = join(root, `case-${count}`);
      for (const [path, contents] of Object.entries(files)) {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(join(directory, path), contents);
      }
      return directory;
    },
    remove: (directory) => rm(directory, { recursive: true, force: true }),
  };
}

function esbuildOptions(
  scenario: ResolverScenario,
  directory: string,
  pluginOptions: Options,
): BuildOptions {
  return {
    absWorkingDir: directory,
    entryPoints: ["entry.js"],
    bundle: true,
    format: "iife",
    globalName: "result",
    platform: scenario.platform,
    ...(scenario.conditions ? { conditions: scenario.conditions } : {}),
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(pluginOptions)],
  };
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return typeof error === "object" && error !== null && "errors" in error && "warnings" in error;
}

async function collectBuild(
  cdn: SyntheticCdnServer,
  run: () => Promise<{
    warnings: Message[];
    metafile?: Metafile;
    outputFiles?: { text: string }[];
  }>,
): Promise<ScenarioBuild> {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
  process.on("unhandledRejection", onUnhandledRejection);
  cdn.startBuild();
  try {
    const result = await run();
    return {
      ok: true,
      errors: [],
      warnings: result.warnings,
      metafile: result.metafile,
      output: result.outputFiles?.[0]?.text,
      requests: cdn.requests(),
      unhandledRejections,
    };
  } catch (error) {
    if (!isBuildFailure(error)) throw error;
    return {
      ok: false,
      errors: error.errors,
      warnings: error.warnings,
      requests: cdn.requests(),
      unhandledRejections,
    };
  } finally {
    // A rejection that nothing handles is reported after the current microtasks.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", onUnhandledRejection);
  }
}

/**
 * Builds a scenario with the real esbuild and the real plugin, in `directory`, against the
 * registry that the CDN model serves. A build that fails is an outcome, not an exception.
 */
export function buildScenario(
  scenario: ResolverScenario,
  directory: string,
  cdn: SyntheticCdnServer,
  pluginOptions: Options = createPluginOptions(scenario),
): Promise<ScenarioBuild> {
  return collectBuild(cdn, () => build(esbuildOptions(scenario, directory, pluginOptions)));
}

/** An esbuild context of a scenario, whose `rebuild` gives the same outcome type as `buildScenario`. */
export interface ScenarioContext {
  rebuild(): Promise<ScenarioBuild>;
  dispose(): Promise<void>;
}

/** Creates an esbuild context for a scenario, for builds that share one plugin `setup` call. */
export async function createScenarioContext(
  scenario: ResolverScenario,
  directory: string,
  cdn: SyntheticCdnServer,
  pluginOptions: Options = createPluginOptions(scenario),
): Promise<ScenarioContext> {
  const created: BuildContext = await context(esbuildOptions(scenario, directory, pluginOptions));
  return {
    rebuild: () => collectBuild(cdn, () => created.rebuild()),
    dispose: () => created.dispose(),
  };
}

/** Runs the bundle of a build in a new context without Node globals, and returns what its `run` function gives. */
export async function runBundle(output: string): Promise<BundleResult> {
  const globals: { result?: { run: () => Promise<BundleResult> } } = {};
  runInNewContext(output, globals, { timeout: 5_000 });
  if (!globals.result) throw new Error("The bundle did not set its global name");
  const result = await globals.result.run();
  return { total: result.total, labels: [...result.labels], trace: [...result.trace] };
}

/** The module IDs of the modules that the plugin loaded, sorted. */
export function readCdnModuleIds(metafile: Metafile | undefined): string[] {
  return Object.keys(metafile?.inputs ?? {})
    .filter((input) => input.startsWith("cdn-imports:"))
    .map((input) => input.slice("cdn-imports:".length))
    .sort();
}

/** Reads the lockfile of a scenario directory; `undefined` when the build wrote none. */
export async function readLockfile(directory: string): Promise<Record<string, string> | undefined> {
  try {
    const lockfile = JSON.parse(
      await readFile(join(directory, "cdn-imports-lock.json"), "utf8"),
    ) as {
      packages: Record<string, string>;
    };
    return lockfile.packages;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Describes a scenario for a failure message: the manifests, the options, and the files of the user. */
export function describeScenario(scenario: ResolverScenario): string {
  const manifests = scenario.registry.packages.flatMap((found) =>
    found.versions.map((version) => {
      const stored = version.unpkgServesStoredBuild ? ", esm.unpkg.com serves a stored build" : "";
      return `  ${JSON.stringify(version.manifest)}\n    files: ${[...version.files.keys()].join(" ")}\n    built at ${version.builtAt}, published at ${version.publishedAt}${stored}`;
    }),
  );
  const tags = scenario.registry.packages.map(
    (found) => `  ${found.name}: ${JSON.stringify(found.distTags)}`,
  );
  const files = Object.entries(scenario.files).map(
    ([path, contents]) => `--- ${path}\n${contents}`,
  );
  return [
    "Registry:",
    ...manifests,
    "Dist-tags:",
    ...tags,
    `Plugin options: ${JSON.stringify(scenario.options)}`,
    `resolvePackage hook: ${JSON.stringify(scenario.hook ?? null)}`,
    `esbuild: ${JSON.stringify({ platform: scenario.platform, conditions: scenario.conditions })}`,
    ...files,
  ].join("\n");
}
