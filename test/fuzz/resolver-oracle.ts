import { Buffer } from "node:buffer";
import { posix } from "node:path";

import type { Metafile } from "esbuild";
import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";
import semverReverseCompare from "semver/functions/rcompare.js";
import semverSatisfies from "semver/functions/satisfies.js";
import semverIntersects from "semver/ranges/intersects.js";
import semverValidRange from "semver/ranges/valid.js";

import { stepsAround } from "./known-findings";
import type { BundleResult, ResolverScenario, ScenarioOptions } from "./resolver-scenario";
import type { CdnBuild, CdnBuildSettings, CdnFaults, SyntheticCdnName } from "./synthetic-cdn";
import { CDN_HOSTS, describeCdnBuild, noCdnFaults, writeEsmShBuildFilePath } from "./synthetic-cdn";
import type { ResolutionSettings, SyntheticFile, SyntheticVersion } from "./synthetic-registry";
import {
  findPublishedFile,
  findVersion,
  isExactVersion,
  moduleLabel,
  resolveRegistryVersion,
  selectHashImport,
  selectPublishedEntry,
} from "./synthetic-registry";

// The oracle: what the README says a build must do, written from the README alone. It shares
// no code with the plugin. It reads the metafile of a build, walks the modules from the files
// of the user, and says at each import which module the README's rules allow.
//
// The README lets the version of a package depend on which request comes first. The oracle
// therefore does not predict one version. It takes the version that the build gave each
// request, and asks whether some order of the requests explains all of them.

/** What a module ID names, as the README writes the URLs of each CDN. */
export interface ParsedModuleId {
  cdn: SyntheticCdnName;
  /**
   * `build` is the URL of a CDN build of a package or a subpath. `build-file` is one file of
   * an esm.sh build, which the build of another package can name by path. `published` is a
   * published file.
   */
  kind: "build" | "build-file" | "published";
  name: string;
  /** The version in the URL, decoded. */
  version: string;
  /** For a build: `""` or the subpath. For a published file: its path in the package. */
  path: string;
  /** For a build: the settings in the URL. */
  settings: CdnBuildSettings;
}

const URL_PACKAGE = /^\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/u;
const ESM_SH_BUILD_FILE = /^\/(?:X-([\w-]+)\/)?(es\d{4}|esnext|node|deno|denonext)\/(.+)\.mjs$/u;

function readQuerySettings(query: URLSearchParams): CdnBuildSettings {
  const list = (key: string) => query.get(key)?.split(",").filter(Boolean);
  const settings: CdnBuildSettings = {};
  const target = query.get("target");
  if (target !== null) settings.target = target;
  const conditions = list("conditions");
  if (conditions) settings.conditions = conditions;
  const deps = list("deps");
  if (deps) settings.deps = deps;
  return settings;
}

/** Reads a module ID as a URL of one of the three CDNs; `undefined` for any other text. */
export function parseModuleId(id: string): ParsedModuleId | undefined {
  if (!URL.canParse(id)) return undefined;
  const url = new URL(id);
  const jsdelivr = url.host === CDN_HOSTS.jsdelivr;
  if (jsdelivr && !url.pathname.startsWith("/npm/")) return undefined;
  const [, name, encoded, rest = ""] =
    URL_PACKAGE.exec(jsdelivr ? url.pathname.slice("/npm".length) : url.pathname) ?? [];
  if (!name || !encoded) return undefined;
  const version = decodeURIComponent(encoded);

  if (jsdelivr) {
    return rest.endsWith("/+esm")
      ? { cdn: "jsdelivr", kind: "build", name, version, path: rest.slice(0, -5), settings: {} }
      : { cdn: "jsdelivr", kind: "published", name, version, path: rest, settings: {} };
  }
  if (url.host === CDN_HOSTS.unpkg) {
    return { cdn: "unpkg", kind: "published", name, version, path: rest, settings: {} };
  }
  if (url.host === CDN_HOSTS.unpkgBuilds) {
    const settings = readQuerySettings(url.searchParams);
    return { cdn: "unpkg", kind: "build", name, version, path: rest, settings };
  }
  if (url.host !== CDN_HOSTS.esm) return undefined;
  if (url.searchParams.has("raw")) {
    return { cdn: "esm", kind: "published", name, version, path: rest, settings: {} };
  }
  const buildFile = ESM_SH_BUILD_FILE.exec(rest);
  if (!buildFile) {
    const settings = readQuerySettings(url.searchParams);
    return { cdn: "esm", kind: "build", name, version, path: rest, settings };
  }
  const [, encodedSettings, target, file = ""] = buildFile;
  const settings: CdnBuildSettings = { target };
  if (encodedSettings !== undefined) {
    for (const line of Buffer.from(encodedSettings, "base64url").toString("utf8").split("\n")) {
      if (line.startsWith("c")) settings.conditions = line.slice(1).split(",");
      if (line.startsWith("d")) settings.deps = line.slice(1).split(",");
    }
  }
  const path = file === (name.split("/").at(-1) ?? name) ? "" : `/${file}`;
  return { cdn: "esm", kind: "build-file", name, version, path, settings };
}

/** Writes the URL of a published file on a CDN, as the README shows it for each one. */
export function publishedFileUrl(
  cdn: SyntheticCdnName,
  name: string,
  version: string,
  file: string,
): string {
  if (cdn === "jsdelivr") return `https://${CDN_HOSTS.jsdelivr}/npm/${name}@${version}${file}`;
  if (cdn === "unpkg") return `https://${CDN_HOSTS.unpkg}/${name}@${version}${file}`;
  return `https://${CDN_HOSTS.esm}/${name}@${version}${file}?raw=true`;
}

/** How one package request is made: the README's "plan". */
export interface RequestPlan {
  cdn: SyntheticCdnName;
  /** A CDN build, or published files. */
  mode: "build" | "published";
  /** Whether the `auto` mode selected the mode, so that published files replace a build that fails. */
  chosenByAuto: boolean;
  /** The build settings with the defaults from esbuild's `platform` and `conditions`; only a build uses them. */
  settings: CdnBuildSettings;
}

function matchesPattern(pattern: string, name: string): boolean {
  const parts = pattern.split("*");
  let position = 0;
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!name.startsWith(part)) return false;
      position = part.length;
    } else if (index === parts.length - 1) {
      return name.length - part.length >= position && name.endsWith(part);
    } else {
      const found = name.indexOf(part, position);
      if (found === -1) return false;
      position = found + part.length;
    }
  }
  return position === name.length;
}

/** Finds the one `packages` entry of a package: its exact name, then the longest pattern, then the first of equal length. */
function findPackagesEntry(
  packages: ScenarioOptions["packages"],
  name: string,
): ScenarioOptions["packages"][string] | undefined {
  if (Object.hasOwn(packages, name)) return packages[name];
  let longest: string | undefined;
  for (const key of Object.keys(packages)) {
    if (!key.includes("*") || !matchesPattern(key, name)) continue;
    if (longest === undefined || key.length > longest.length) longest = key;
  }
  return longest === undefined ? undefined : packages[longest];
}

/**
 * The README's mode table for `auto`: a CDN build only where the CDN can make one that matches
 * the esbuild build. esm.sh: a build, but published files for a Node build. jsDelivr: a build
 * for a browser build without esbuild `conditions`, and published files otherwise. UNPKG:
 * published files.
 */
export function selectAutoMode(
  cdn: SyntheticCdnName,
  platform: ResolverScenario["platform"],
  conditions: readonly string[] | undefined,
): "build" | "published" {
  if (cdn === "unpkg") return "published";
  if (cdn === "esm") return platform === "node" ? "published" : "build";
  return platform === "browser" && (conditions?.length ?? 0) === 0 ? "build" : "published";
}

/** Makes the plan of a package request from the options, as the README's sections `mode`, `build`, and `packages` describe it. */
export function planRequest(
  scenario: ResolverScenario,
  name: string,
  commonJs: boolean,
  hookMode?: "auto" | "cdn-build" | "published",
): RequestPlan {
  const { options, platform, conditions } = scenario;
  const entry = findPackagesEntry(options.packages, name);
  const cdn = entry?.cdn ?? options.cdn;
  const requestedMode = hookMode ?? entry?.mode ?? options.mode;
  // A `require()` gets published files, in every mode.
  let mode: RequestPlan["mode"];
  if (commonJs || requestedMode === "published") mode = "published";
  else if (requestedMode === "cdn-build") mode = "build";
  else mode = selectAutoMode(cdn, platform, conditions);

  // The plugin merges `build` with the global `build`, one setting at a time.
  const build = { ...options.build, ...entry?.build };
  const settings: CdnBuildSettings = {};
  const target = build.target ?? (platform === "node" ? "node" : undefined);
  if (target !== undefined) settings.target = target;
  const buildConditions = build.conditions ?? (conditions?.length ? conditions : undefined);
  if (buildConditions !== undefined) settings.conditions = buildConditions;
  if (build.deps !== undefined) settings.deps = build.deps;
  return { cdn, mode, chosenByAuto: requestedMode === "auto", settings };
}

/** Where a package request is written. The version rule differs for each. */
export type RequestOrigin = "user-file" | "published-file" | "build-url" | "build-file";

/** One request for a package in a build, with all that the version rule reads, and the version that the build gave it. */
export interface VersionRequest {
  name: string;
  origin: RequestOrigin;
  /** Who asks, for a message. */
  importer: string;
  /** In a file of the user: the version in the specifier. In a build: the version in the URL. */
  written?: string;
  /** In a published file: the range that the manifest of the importing package declares, and whether as a peer dependency. */
  declared?: { range: string; peer: boolean };
  /** In a file of the user: the range that the `package.json` of the project declares. */
  projectRange?: string;
  /** For a URL in a build: the range that the manifest of the package of that build declares. */
  importerDeclared?: string;
  /** For a URL in a build: the version that `build.deps` names for the package. */
  depsVersion?: string;
  /** The version that the `resolvePackage` hook returned. */
  hookVersion?: string;
  /** The version in the module ID that the build gave this request. */
  actual: string;
}

function isOnSameReleaseLine(version: string, other: string): boolean {
  const major = semverMajor(version);
  if (major !== semverMajor(other)) return false;
  // Below 1.0.0 the minor version is the line.
  return major > 0 || semverMinor(version) === semverMinor(other);
}

function satisfiesRange(version: string, range: string): boolean {
  // npm says that `2.0.0-beta.1` does not satisfy `>=1.0.0`. The plugin lets a request share a
  // prerelease that the build already has, and the README does not say which meaning it uses.
  return semverSatisfies(version, range, {
    includePrerelease: stepsAround("prerelease-shares-range"),
  });
}

function highest(versions: string[]): string | undefined {
  return [...versions].sort(semverReverseCompare)[0];
}

/** What the version rule of one package starts with: the pin, the entries of the lockfile, and the registry that answers a tag or range. */
export interface VersionRuleSettings {
  scenario: ResolverScenario;
  name: string;
  /** By tag or range: the exact version in the lockfile. */
  lockfile: ReadonlyMap<string, string>;
}

/** What the version rule of one package knows at one moment of a build. */
interface VersionRuleState {
  /** The versions of the package that the build has. */
  inBuild: string[];
  /** By tag or range: the exact version that it got, from the lockfile or in this build. */
  answers: Map<string, string>;
  /** The tags and ranges that a CDN was asked for, in order. */
  asked: string[];
  /** Whether a request found that a pin does not apply to it, which the plugin reports. */
  pinConflict: boolean;
}

/**
 * The README's order for the exact version of a request ("Versions"): an exact version that a
 * person wrote is used as written; then a version that the build already has, if the request
 * can share it; then the entry of the lockfile; then the answer of the CDN.
 */
function selectExactVersion(
  settings: VersionRuleSettings,
  state: VersionRuleState,
  requested: string,
  chosenByCdn: boolean,
  importerDeclared: string | undefined,
): string {
  const exact = isExactVersion(requested);
  if (exact && !chosenByCdn) return requested;
  if (exact) {
    // An exact version in a URL of a CDN build shares a version of the same major version.
    const sameLine = highest(
      state.inBuild.filter((version) => isOnSameReleaseLine(version, requested)),
    );
    if (sameLine !== undefined) return sameLine;
    // With another major version, the range that the package of the build declares decides.
    if (
      state.inBuild.length > 0 &&
      importerDeclared !== undefined &&
      semverValidRange(importerDeclared)
    ) {
      const accepted = highest(
        state.inBuild.filter((version) => satisfiesRange(version, importerDeclared)),
      );
      if (accepted !== undefined) return accepted;
    }
    return requested;
  }
  if (semverValidRange(requested) !== null) {
    const shared = highest(state.inBuild.filter((version) => satisfiesRange(version, requested)));
    if (shared !== undefined) {
      // A range that shares a version gets an entry with that version.
      if (!state.answers.has(requested)) state.answers.set(requested, shared);
      return shared;
    }
  }
  // The same tag got a version earlier in the build, or the lockfile has an entry.
  const answered = state.answers.get(requested);
  if (answered !== undefined) return answered;
  state.asked.push(requested);
  const answer = resolveRegistryVersion(settings.scenario.registry, settings.name, requested);
  // Without an answer the request keeps its tag or range.
  if (answer === undefined) return requested;
  state.answers.set(requested, answer);
  return answer;
}

/** Whether a request allows the major version of a pin (its minor version below 1.0.0). */
export function allowsPinLine(requested: string, pin: string): boolean {
  if (!isExactVersion(pin)) return true;
  const major = semverMajor(pin);
  const line = major > 0 ? `^${major}.0.0` : `~0.${semverMinor(pin)}.0`;
  if (isExactVersion(requested)) {
    // `2.0.0-beta.1` has the major version 2. The plugin tests it against the range `^2.0.0`,
    // which starts above every prerelease of 2.0.0.
    return stepsAround("prerelease-pin-line")
      ? semverSatisfies(requested, line, { includePrerelease: true })
      : isOnSameReleaseLine(requested, pin);
  }
  // A tag has no major version to compare.
  if (semverValidRange(requested) === null) return true;
  return semverIntersects(requested, line, { includePrerelease: true });
}

/**
 * Applies the pin rules to one request, as the README describes them in "Versions" and in "How
 * imports resolve", and returns what the request then asks for: the `versions` pin where it
 * applies, then the version in the import, the range that the importer declares, and `latest`.
 * `conflict` says that a pin does not apply to the request, which the plugin reports.
 */
function applyPinRules(
  settings: VersionRuleSettings,
  state: VersionRuleState,
  request: VersionRequest,
): { requested: string; conflict: boolean } {
  const pin = settings.scenario.options.versions[request.name];
  if (request.origin === "user-file") {
    const requested = pin ?? request.written ?? request.projectRange ?? "latest";
    return { requested, conflict: false };
  }

  if (request.origin === "published-file") {
    const { declared } = request;
    if (pin === undefined) return { requested: declared?.range ?? "latest", conflict: false };
    // A pin always applies to a peer dependency. For a regular dependency it applies when the
    // declared range allows the major version of the pin.
    if (declared === undefined || declared.peer) return { requested: pin, conflict: false };
    // A pin that is a tag or a range has the major version of the version that it means.
    const pinned = isExactVersion(pin) ? pin : selectPinVersion(settings, state, pin);
    return allowsPinLine(declared.range, pinned)
      ? { requested: pin, conflict: false }
      : { requested: declared.range, conflict: true };
  }

  // A URL in a CDN build: a pin, then the version that `build.deps` names, then the URL's.
  const requested = request.depsVersion ?? request.written ?? "latest";
  if (pin === undefined || pin === requested) return { requested, conflict: false };
  const pinned = selectPinVersion(settings, state, pin);
  const applies =
    pinned === requested ||
    allowsPinLine(requested, pinned) ||
    (isExactVersion(requested) &&
      isExactVersion(pinned) &&
      request.importerDeclared !== undefined &&
      semverValidRange(request.importerDeclared) !== null &&
      satisfiesRange(pinned, request.importerDeclared));
  return applies ? { requested: pin, conflict: false } : { requested, conflict: true };
}

/**
 * Gives one request its version: the pin rules, then the `resolvePackage` hook, then the
 * README's order for the exact version.
 */
function resolveVersionRequest(
  settings: VersionRuleSettings,
  state: VersionRuleState,
  request: VersionRequest,
): string {
  // A file that a build names by path is used as written, and is no package request.
  if (request.origin === "build-file") return request.written ?? request.actual;
  // The pin rules run before the hook: a pin that is a tag or a range can ask a CDN for its
  // exact version, also when the hook then returns another version.
  const { requested, conflict } = applyPinRules(settings, state, request);
  // A version from the hook wins over a pin, and an exact one is used as written.
  if (request.hookVersion !== undefined) {
    return selectExactVersion(settings, state, request.hookVersion, false, undefined);
  }
  if (conflict) state.pinConflict = true;
  return selectExactVersion(
    settings,
    state,
    requested,
    request.origin === "build-url",
    request.importerDeclared,
  );
}

/** The exact version of a pin that is a tag or a range: a request for that tag or range, which puts no version into the build. */
function selectPinVersion(
  settings: VersionRuleSettings,
  state: VersionRuleState,
  pin: string,
): string {
  return selectExactVersion(settings, state, pin, false, undefined);
}

function describeRequest(request: VersionRequest): string {
  const parts = [`${request.importer} (${request.origin})`];
  if (request.written !== undefined) parts.push(`written ${request.written}`);
  if (request.declared) {
    parts.push(`declares ${request.declared.range}${request.declared.peer ? " as a peer" : ""}`);
  }
  if (request.projectRange !== undefined) parts.push(`project range ${request.projectRange}`);
  if (request.importerDeclared !== undefined) {
    parts.push(`its package declares ${request.importerDeclared}`);
  }
  if (request.depsVersion !== undefined) parts.push(`build.deps names ${request.depsVersion}`);
  if (request.hookVersion !== undefined) parts.push(`the hook returns ${request.hookVersion}`);
  return `${parts.join(", ")} -> ${request.actual}`;
}

function requestKey(request: VersionRequest, withActual: boolean): string {
  return JSON.stringify([
    request.origin,
    request.written,
    request.declared,
    request.projectRange,
    request.importerDeclared,
    request.depsVersion,
    request.hookVersion,
    withActual ? request.actual : undefined,
  ]);
}

function newVersionRuleState(settings: VersionRuleSettings): VersionRuleState {
  return { inBuild: [], answers: new Map(settings.lockfile), asked: [], pinConflict: false };
}

function cloneVersionRuleState(state: VersionRuleState): VersionRuleState {
  return {
    inBuild: [...state.inBuild],
    answers: new Map(state.answers),
    asked: [...state.asked],
    pinConflict: state.pinConflict,
  };
}

function applyVersionRequest(
  settings: VersionRuleSettings,
  state: VersionRuleState,
  request: VersionRequest,
): string {
  const version = resolveVersionRequest(settings, state, request);
  if (isExactVersion(version) && !state.inBuild.includes(version)) state.inBuild.push(version);
  return version;
}

/** How the version rule ends for the requests of one package in one order. */
export interface VersionRuleOutcome {
  /** The versions of the package in the build, sorted. */
  versions: string[];
  /** The tags and ranges for which a CDN was asked, sorted. */
  asked: string[];
  /** The tags and ranges that got a version, with that version. */
  answers: Map<string, string>;
  /** Whether a pin did not apply to a request, which the plugin reports as two versions. */
  pinConflict: boolean;
}

function readOutcome(state: VersionRuleState): VersionRuleOutcome {
  return {
    versions: [...state.inBuild].sort(),
    asked: [...state.asked].sort(),
    answers: state.answers,
    pinConflict: state.pinConflict,
  };
}

function withoutIndex<Item>(items: readonly Item[], index: number): Item[] {
  return items.filter((_, position) => position !== index);
}

// How many orders the search tries before it gives up and accepts the build.
const SEARCH_BUDGET = 20_000;

/**
 * Searches for an order of the requests of one package in which the README's rules give each
 * request the version that the build gave it. `undefined` means that no order does, so the
 * build broke a rule. Two requests that are written alike and got one version count as one.
 */
export function explainPackageVersions(
  settings: VersionRuleSettings,
  requests: VersionRequest[],
): VersionRuleOutcome | undefined {
  const distinct = [
    ...new Map(requests.map((request) => [requestKey(request, true), request])).values(),
  ];
  let budget = SEARCH_BUDGET;
  const search = (
    state: VersionRuleState,
    remaining: VersionRequest[],
  ): VersionRuleState | undefined => {
    if (remaining.length === 0) return state;
    for (const [index, request] of remaining.entries()) {
      budget -= 1;
      if (budget < 0) return state;
      const next = cloneVersionRuleState(state);
      if (applyVersionRequest(settings, next, request) !== request.actual) continue;
      const found = search(next, withoutIndex(remaining, index));
      if (found) return found;
    }
    return undefined;
  };
  const found = search(newVersionRuleState(settings), distinct);
  return found && readOutcome(found);
}

/**
 * What must be alike in every order: with `versions`, the version of each request; with
 * `requests`, also the tags and ranges for which a CDN is asked. Two ranges that share one
 * version give one result in both orders, but the one that comes first asks the CDN.
 */
export type OutcomeComparison = "versions" | "requests";

// With more requests than this, the oracle does not try every order.
const MAX_REQUESTS_FOR_EVERY_ORDER = 6;

/**
 * Runs the version rule of one package for every order of its requests, and returns the
 * outcome when every order ends alike. `undefined` means that the outcome depends on the
 * order, as the README says it can, or that the package has too many requests to try every
 * order.
 */
export function findOrderIndependentOutcome(
  settings: VersionRuleSettings,
  requests: VersionRequest[],
  compare: OutcomeComparison = "versions",
): VersionRuleOutcome | undefined {
  const distinct = [
    ...new Map(requests.map((request) => [requestKey(request, false), request])).values(),
  ];
  if (distinct.length > MAX_REQUESTS_FOR_EVERY_ORDER) return undefined;
  let first: { signature: string; outcome: VersionRuleOutcome } | undefined;
  let alike = true;
  const visit = (state: VersionRuleState, assigned: string[], remaining: VersionRequest[]) => {
    if (!alike) return;
    if (remaining.length === 0) {
      const outcome = readOutcome(state);
      const signature = JSON.stringify([
        [...assigned].sort(),
        outcome.pinConflict,
        compare === "requests" ? outcome.asked : [],
      ]);
      if (first === undefined) first = { signature, outcome };
      else if (first.signature !== signature) alike = false;
      return;
    }
    for (const [index, request] of remaining.entries()) {
      const next = cloneVersionRuleState(state);
      const version = applyVersionRequest(settings, next, request);
      visit(
        next,
        [...assigned, `${requestKey(request, false)}=${version}`],
        withoutIndex(remaining, index),
      );
    }
  };
  visit(newVersionRuleState(settings), [], distinct);
  return alike ? first?.outcome : undefined;
}

/** One module of the bundle, as the oracle expects it at its module ID. */
export interface WalkedModule {
  id: string;
  /** The label that the module adds to the trace when it runs; `undefined` for a module that only re-exports another. */
  label: string | undefined;
  /** The label that an importer reads from this module. */
  exportedLabel: string;
  /** The number that the module adds. */
  value: number;
  /** The module IDs of its imports, one for each import. */
  imports: string[];
  name: string;
  version: string;
  /** Whether the module holds the state of its package, so that it is one instance of it. */
  holdsState: boolean;
  /** Whether the module holds a CDN build, or published files. */
  served: "build" | "published";
}

/** One package request of the build: who asked, what the plan is, and which module it got. */
export interface WalkedRequest {
  version: VersionRequest;
  subpath: string;
  commonJs: boolean;
  plan: RequestPlan;
  /** The module ID that the build gave the request. */
  moduleId: string;
  /** Whether published files are in the bundle under the module ID of a build that failed. */
  replacedByPublishedFiles: boolean;
  /** Whether a `require()` got the CommonJS view of the CDN build that an `import` gets. `moduleId` is then the build. */
  throughCommonJsView: boolean;
}

/** What the oracle found when it walked the modules of a build. */
export interface BuildWalk {
  /** By module ID. */
  modules: Map<string, WalkedModule>;
  requests: WalkedRequest[];
  /** Each place where the build differs from what the README says. Empty for a build that follows it. */
  problems: string[];
  /** For each import of the user, in the order of the scenario by file: the module ID that it got. */
  userModuleIds: string[];
  /** The module IDs of failed builds that stay in the bundle as jsDelivr's module that throws. */
  failedBuildStubs: string[];
}

type MetafileImport = Metafile["inputs"][string]["imports"][number];

/** The esbuild namespace of the module that a `require()` of a shared package gets: a CommonJS view whose path is the URL of a CDN build. */
export const COMMONJS_VIEW_NAMESPACE = "cdn-imports-commonjs-view";

/** What a package request reached in the metafile: a CDN module, or the CommonJS view of one. */
interface ReachedPackageModule {
  id: string;
  throughCommonJsView: boolean;
}

/**
 * Reports whether the plugin must have known that a package is shared when it resolved this
 * request, whatever the order of requests: a file of the user names it, the user pinned it, the
 * project's `package.json` declares it, or the requesting package declares it as a peer
 * dependency. A package that becomes shared only later in the build may still get published
 * files for an earlier `require()`; the README calls that order dependence a known limit.
 */
function isSharedWhenRequested(
  scenario: ResolverScenario,
  request: Omit<VersionRequest, "actual">,
): boolean {
  return (
    request.origin === "user-file" ||
    scenario.options.versions[request.name] !== undefined ||
    readProjectRange(scenario, request.name) !== undefined ||
    request.declared?.peer === true
  );
}

const IMPORT_KINDS = {
  import: "import-statement",
  require: "require-call",
  dynamic: "dynamic-import",
} as const;

/** Reads what the project's `package.json` declares for a package: the first of the four fields with a range that a CDN can resolve. */
export function readProjectRange(scenario: ResolverScenario, name: string): string | undefined {
  if (!scenario.options.packageJson) return undefined;
  const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  for (const field of fields) {
    const range = scenario.projectPackageJson[field]?.[name];
    if (range === undefined || range === "" || range === "*" || /[:/]/u.test(range)) continue;
    return range;
  }
  return undefined;
}

function readDeclaredRange(
  version: SyntheticVersion,
  name: string,
): { range: string; peer: boolean } | undefined {
  const { manifest } = version;
  const range = manifest.optionalDependencies?.[name] ?? manifest.dependencies?.[name];
  if (range !== undefined) return { range, peer: false };
  const peerRange = manifest.peerDependencies?.[name];
  return peerRange === undefined ? undefined : { range: peerRange, peer: true };
}

function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  const subpath = parts.slice(length).join("/");
  return { name: parts.slice(0, length).join("/"), subpath: subpath === "" ? "" : `/${subpath}` };
}

function sameSet(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  return JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());
}

/**
 * Walks the modules of a build from the files of the user. At each import it compares the
 * module ID in the metafile with what the README's rules give: the CDN and mode of the plan,
 * the build settings in the URL, the entry file of published files, and the files that
 * relative imports mean. It takes the version of each package request from the module ID, and
 * `checkPackageVersions` then tests those versions against the version rule.
 */
export function walkBuild(
  scenario: ResolverScenario,
  metafile: Metafile,
  faults: CdnFaults = noCdnFaults(),
): BuildWalk {
  const { registry, platform, conditions, hook } = scenario;
  const walk: BuildWalk = {
    modules: new Map(),
    requests: [],
    problems: [],
    userModuleIds: [],
    failedBuildStubs: [],
  };
  const problem = (text: string) => walk.problems.push(text);

  const locateImport = (
    importer: string,
    original: string,
    kind: MetafileImport["kind"],
  ): MetafileImport | undefined => {
    const input = metafile.inputs[importer];
    const found = input?.imports.find(
      (candidate) => candidate.original === original && candidate.kind === kind,
    );
    if (!found) {
      problem(`${importer} has no import of ${JSON.stringify(original)} (${kind}) in the metafile`);
    }
    return found;
  };

  // A package request: a CDN module, or for a `require()` the CommonJS view of a CDN build. A
  // view has one import, the build, under the module ID that an `import` of the package gets.
  const findPackageImport = (
    importer: string,
    original: string,
    kind: MetafileImport["kind"],
  ): ReachedPackageModule | undefined => {
    const found = locateImport(importer, original, kind);
    if (!found || found.external || !found.path.startsWith(`${COMMONJS_VIEW_NAMESPACE}:`)) {
      const id = found && checkCdnModule(importer, original, found);
      return id === undefined ? undefined : { id, throughCommonJsView: false };
    }
    const buildUrl = found.path.slice(COMMONJS_VIEW_NAMESPACE.length + 1);
    if (kind !== "require-call") {
      problem(
        `${importer} imports ${JSON.stringify(original)} (${kind}) as the CommonJS view ${found.path}, and only a require() gets a view`,
      );
      return undefined;
    }
    const viewImports = metafile.inputs[found.path]?.imports ?? [];
    const [onlyImport] = viewImports;
    if (
      viewImports.length !== 1 ||
      onlyImport?.external === true ||
      onlyImport?.path !== `cdn-imports:${buildUrl}`
    ) {
      problem(
        `the CommonJS view ${found.path} does not import the build ${buildUrl} alone: it imports ${JSON.stringify(viewImports.map(({ path }) => path))}`,
      );
      return undefined;
    }
    return { id: buildUrl, throughCommonJsView: true };
  };

  const findImport = (
    importer: string,
    original: string,
    kind: MetafileImport["kind"],
  ): string | undefined => {
    const found = locateImport(importer, original, kind);
    return found && checkCdnModule(importer, original, found);
  };

  const checkCdnModule = (
    importer: string,
    original: string,
    found: MetafileImport,
  ): string | undefined => {
    if (found.external || !found.path.startsWith("cdn-imports:")) {
      problem(
        `${importer} imports ${JSON.stringify(original)} as ${found.path}, which is no CDN module`,
      );
      return undefined;
    }
    return found.path.slice("cdn-imports:".length);
  };

  const resolution = (commonJs: boolean): ResolutionSettings => ({
    commonJs,
    platform,
    conditions,
  });

  // A published file under `id`. After a failed build, `id` is the module ID of the build,
  // and the file is the published entry that replaces it.
  const visitPublishedFile = (
    id: string,
    cdn: SyntheticCdnName,
    version: SyntheticVersion,
    file: SyntheticFile,
  ) => {
    if (walk.modules.has(id)) return;
    const label = moduleLabel(version, "published", file.path, file.holdsState);
    const module: WalkedModule = {
      id,
      label,
      exportedLabel: label,
      value: file.value,
      imports: [],
      name: version.name,
      version: version.version,
      holdsState: file.holdsState,
      served: "published",
    };
    walk.modules.set(id, module);
    const commonJs = file.format === "cjs";
    const kind = commonJs ? "require-call" : "import-statement";
    const importer = `${version.name}@${version.version}`;
    for (const fileImport of file.imports) {
      const reached = findPackageImport(`cdn-imports:${id}`, fileImport.written, kind);
      if (reached === undefined) continue;
      const actual = reached.id;
      module.imports.push(actual);

      let specifier: string | undefined;
      let targetFile: string | undefined;
      if (fileImport.written.startsWith("#")) {
        // The `imports` field maps the name to a file of the package, or to another package.
        const target = selectHashImport(version, fileImport.written, resolution(commonJs));
        if (target && "file" in target) targetFile = target.file;
        else specifier = target?.specifier;
      } else if (fileImport.type === "relative") {
        // The path that the specifier means, from the directory of the importing file.
        const path = posix.join(posix.dirname(file.path), fileImport.written);
        targetFile = findPublishedFile(version, path, resolution(commonJs));
      } else {
        specifier = fileImport.written;
      }

      if (specifier !== undefined) {
        const { name, subpath } = splitSpecifier(specifier);
        visitPackageRequest(actual, {
          name,
          subpath,
          commonJs,
          version: {
            name,
            origin: "published-file",
            importer,
            declared: readDeclaredRange(version, name),
          },
          importerPackage: version.name,
          throughCommonJsView: reached.throughCommonJsView,
        });
        continue;
      }
      if (reached.throughCommonJsView) {
        problem(
          `${importer}${file.path} requires ${fileImport.written}, a file of its own package, and gets the CommonJS view of ${actual}`,
        );
        continue;
      }
      const target = targetFile === undefined ? undefined : version.files.get(targetFile);
      if (!target) {
        problem(
          `${importer}${file.path} imports ${fileImport.written}, which names no published file`,
        );
        continue;
      }
      const expected = publishedFileUrl(cdn, version.name, version.version, target.path);
      if (actual !== expected) {
        problem(
          `${importer}${file.path} imports ${fileImport.written}: the module ID is ${actual}, and the published file is ${expected}`,
        );
        continue;
      }
      visitPublishedFile(actual, cdn, version, target);
    }
  };

  // The module that holds the code of a CDN build: the build URL on jsDelivr and
  // esm.unpkg.com, and a build file on esm.sh.
  const visitBuildCode = (id: string, build: CdnBuild) => {
    if (walk.modules.has(id)) return;
    const module: WalkedModule = {
      id,
      label: build.label,
      exportedLabel: build.label,
      value: build.value,
      imports: [],
      name: build.version.name,
      version: build.version.version,
      holdsState: build.holdsState,
      served: "build",
    };
    walk.modules.set(id, module);
    const importer = `${build.version.name}@${build.version.version}`;
    for (const buildImport of build.imports) {
      const actual = findImport(`cdn-imports:${id}`, buildImport.specifier, "import-statement");
      if (actual === undefined) continue;
      module.imports.push(actual);
      const { dependency } = buildImport;

      if (buildImport.type === "build-file") {
        // The plugin uses a build file path as written, and records the version of the file.
        const expected = new URL(buildImport.specifier, id).href;
        if (actual !== expected) {
          problem(
            `the build of ${importer} names ${buildImport.specifier}: the module ID is ${actual}, not the path as written`,
          );
          continue;
        }
        const parsed = parseModuleId(actual);
        const named = parsed && findVersion(registry, parsed.name, parsed.version);
        const namedBuild =
          parsed && named && describeCdnBuild(registry, "esm", named, parsed.path, parsed.settings);
        if (!namedBuild) {
          problem(
            `the build of ${importer} names ${buildImport.specifier}, which the CDN model cannot build`,
          );
          continue;
        }
        walk.requests.push({
          version: {
            name: dependency.name,
            origin: "build-file",
            importer,
            written: buildImport.requested,
            actual: buildImport.requested,
          },
          subpath: dependency.subpath,
          commonJs: false,
          plan: { cdn: "esm", mode: "build", chosenByAuto: false, settings: namedBuild.settings },
          moduleId: actual,
          replacedByPublishedFiles: false,
          throughCommonJsView: false,
        });
        visitBuildCode(actual, namedBuild);
        continue;
      }

      const plan = planRequest(scenario, dependency.name, false);
      visitPackageRequest(actual, {
        name: dependency.name,
        subpath: dependency.subpath,
        commonJs: false,
        version: {
          name: dependency.name,
          origin: "build-url",
          importer,
          written: buildImport.requested,
          importerDeclared: readDeclaredRange(build.version, dependency.name)?.range,
          depsVersion: plan.settings.deps
            ?.find((entry) => entry.startsWith(`${dependency.name}@`))
            ?.slice(dependency.name.length + 1),
        },
        importerPackage: build.version.name,
        throughCommonJsView: false,
      });
    }
  };

  const visitPackageRequest = (
    actual: string,
    request: {
      name: string;
      subpath: string;
      commonJs: boolean;
      version: Omit<VersionRequest, "actual">;
      /** The package of the importing CDN module; `undefined` for a file of the user. */
      importerPackage: string | undefined;
      throughCommonJsView: boolean;
    },
  ) => {
    const { name, subpath, commonJs, throughCommonJsView } = request;
    const what = `${request.version.importer} -> ${name}${subpath}`;
    let hookVersion: string | undefined;
    let hookMode: "auto" | "cdn-build" | "published" | undefined;
    if (hook && hook.kind !== "nothing" && hook.package === name) {
      if (hook.kind === "version") hookVersion = hook.version;
      else if (hook.kind === "mode") hookMode = hook.mode;
      else if (request.importerPackage === hook.importer) hookVersion = hook.version;
    }
    // A require() of a shared package gets the CDN build that an import gets, through its
    // CommonJS view, whenever an import gets a build. Any other require() gets published files.
    const importPlan = planRequest(scenario, name, false, hookMode);
    const plan =
      commonJs && !throughCommonJsView ? planRequest(scenario, name, true, hookMode) : importPlan;
    if (throughCommonJsView && importPlan.mode !== "build") {
      problem(
        `${what}: the require() gets the CommonJS view of ${actual}, and an import of the package gets published files`,
      );
    }
    if (
      commonJs &&
      !throughCommonJsView &&
      importPlan.mode === "build" &&
      isSharedWhenRequested(scenario, request.version)
    ) {
      problem(
        `${what}: the package is shared, and the require() gets ${actual}, not the CommonJS view of the CDN build that an import gets`,
      );
    }
    const parsed = parseModuleId(actual);
    if (!parsed || parsed.name !== name) {
      problem(`${what}: the module ID ${actual} does not name the package`);
      return;
    }
    const versionRequest: VersionRequest = {
      ...request.version,
      hookVersion,
      actual: parsed.version,
    };
    const walked: WalkedRequest = {
      version: versionRequest,
      subpath,
      commonJs,
      plan,
      moduleId: actual,
      replacedByPublishedFiles: false,
      throughCommonJsView,
    };
    walk.requests.push(walked);

    if (parsed.cdn !== plan.cdn) {
      problem(`${what}: the module ID ${actual} is on another CDN than the plan (${plan.cdn})`);
      return;
    }
    const expectedKind = plan.mode === "build" ? "build" : "published";
    if (parsed.kind !== expectedKind) {
      problem(
        `${what}: the module ID ${actual} is a ${parsed.kind} URL, and the plan is ${plan.mode}`,
      );
      return;
    }
    const version = findVersion(registry, name, parsed.version);
    if (!version) {
      problem(`${what}: the module ID ${actual} names a version that the registry does not have`);
      return;
    }

    if (plan.mode === "published") {
      const entry = selectPublishedEntry(version, subpath, resolution(commonJs));
      const file = entry === undefined ? undefined : version.files.get(entry);
      if (!file) {
        problem(`${what}: ${name}@${parsed.version} has no published entry for this import`);
        return;
      }
      if (parsed.path !== file.path) {
        problem(`${what}: the module ID ${actual} is not the published entry ${file.path}`);
        return;
      }
      visitPublishedFile(actual, plan.cdn, version, file);
      return;
    }

    if (parsed.path !== subpath) {
      problem(`${what}: the build URL ${actual} names another subpath`);
      return;
    }
    // esm.sh needs a target in every build URL.
    const expectedTarget = plan.settings.target ?? (plan.cdn === "esm" ? "es2022" : undefined);
    if (
      plan.cdn !== "jsdelivr" &&
      (parsed.settings.target !== expectedTarget ||
        !sameSet(parsed.settings.conditions, plan.settings.conditions) ||
        !sameSet(parsed.settings.deps, plan.settings.deps))
    ) {
      problem(
        `${what}: the build URL ${actual} has other build settings than the plan ${JSON.stringify({ ...plan.settings, target: expectedTarget })}`,
      );
      return;
    }

    const failed = faults.failedBuilds.get(`${name}@${parsed.version}`);
    if (failed !== undefined && plan.chosenByAuto) {
      // Published files replace the build, under its module ID, selected as for an `import`.
      const entry = selectPublishedEntry(version, subpath, resolution(false));
      const file = entry === undefined ? undefined : version.files.get(entry);
      if (!file) {
        problem(
          `${what}: ${name}@${parsed.version} has no published entry to replace its failed build`,
        );
        return;
      }
      walked.replacedByPublishedFiles = true;
      visitPublishedFile(actual, plan.cdn, version, file);
      return;
    }

    if (failed !== undefined) {
      // `mode: "cdn-build"` keeps the failure. Only jsDelivr answers it with a module, which
      // throws when the bundle runs. Any other failed build is a load error.
      if (plan.cdn !== "jsdelivr" || failed !== "stub") {
        problem(`${what}: the build ${actual} failed, and the bundle holds it`);
        return;
      }
      walk.failedBuildStubs.push(actual);
      walk.modules.set(actual, {
        id: actual,
        label: undefined,
        exportedLabel: "",
        value: Number.NaN,
        imports: [],
        name,
        version: version.version,
        holdsState: false,
        served: "build",
      });
      return;
    }

    const build = describeCdnBuild(registry, plan.cdn, version, subpath, parsed.settings);
    if (!build) {
      problem(`${what}: the CDN model has no build for ${actual}`);
      return;
    }
    if (plan.cdn !== "esm") {
      visitBuildCode(actual, build);
      return;
    }
    // An esm.sh package URL re-exports the build file, which holds the code.
    if (walk.modules.has(actual)) return;
    const path = writeEsmShBuildFilePath(name, version.version, subpath, build.settings);
    const buildFileId = findImport(`cdn-imports:${actual}`, path, "import-statement");
    if (buildFileId === undefined) return;
    walk.modules.set(actual, {
      id: actual,
      label: undefined,
      exportedLabel: build.label,
      value: 0,
      imports: [buildFileId],
      name,
      version: version.version,
      holdsState: false,
      served: "build",
    });
    if (buildFileId !== new URL(path, actual).href) {
      problem(
        `${what}: the package URL ${actual} re-exports ${path}, and the module ID is ${buildFileId}`,
      );
      return;
    }
    visitBuildCode(buildFileId, build);
  };

  for (const file of ["entry.js", "second.js"]) {
    for (const userImport of scenario.imports) {
      if (userImport.file !== file) continue;
      const reached = findPackageImport(file, userImport.specifier, IMPORT_KINDS[userImport.kind]);
      walk.userModuleIds.push(reached?.id ?? "");
      if (reached === undefined) continue;
      visitPackageRequest(reached.id, {
        name: userImport.name,
        subpath: userImport.subpath,
        commonJs: userImport.kind === "require",
        version: {
          name: userImport.name,
          origin: "user-file",
          importer: file,
          written: userImport.written,
          projectRange: readProjectRange(scenario, userImport.name),
        },
        importerPackage: undefined,
        throughCommonJsView: reached.throughCommonJsView,
      });
    }
  }

  // A require() gets a view only of a package that is shared by the end of the build.
  const shared = findSharedPackages(scenario, walk);
  for (const request of walk.requests) {
    if (request.throughCommonJsView && !shared.has(request.version.name)) {
      problem(
        `${request.version.importer} requires ${request.version.name}${request.subpath} and gets the CommonJS view of ${request.moduleId}, and the package is not shared`,
      );
    }
  }

  // Every module that the plugin loaded must be one that the walk reached.
  for (const input of Object.keys(metafile.inputs)) {
    if (!input.startsWith("cdn-imports:")) continue;
    const id = input.slice("cdn-imports:".length);
    if (!walk.modules.has(id))
      problem(`the bundle holds ${id}, which no import that the oracle knows leads to`);
  }
  return walk;
}

/** The requests of a walk by package name. */
export function groupRequestsByPackage(walk: BuildWalk): Map<string, VersionRequest[]> {
  const byPackage = new Map<string, VersionRequest[]>();
  for (const { version } of walk.requests) {
    byPackage.set(version.name, [...(byPackage.get(version.name) ?? []), version]);
  }
  return byPackage;
}

/**
 * Tests the version that each package request got against the README's version rule. For each
 * package it searches for an order of the requests that explains every version. It returns one
 * text for each package that no order explains.
 */
export function checkPackageVersions(
  scenario: ResolverScenario,
  walk: BuildWalk,
  lockfile: ReadonlyMap<string, string> = new Map(),
): string[] {
  const problems: string[] = [];
  for (const [name, requests] of groupRequestsByPackage(walk)) {
    const settings: VersionRuleSettings = {
      scenario,
      name,
      lockfile: readPackageLock(lockfile, name),
    };
    if (explainPackageVersions(settings, requests)) continue;
    const pin = scenario.options.versions[name];
    problems.push(
      `No order of the requests for ${name} gives these versions by the README's rules${pin === undefined ? "" : ` (pinned to ${pin})`}:\n${requests.map((request) => `    ${describeRequest(request)}`).join("\n")}`,
    );
  }
  return problems;
}

/**
 * The tags and ranges that got a version in a build, as `name@requested`, with that version:
 * what the lockfile of the build holds, in the order of requests that explains the build. In
 * another order, a range can have the version that it shared.
 */
export function explainVersionAnswers(
  scenario: ResolverScenario,
  walk: BuildWalk,
  lockfile: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const answers = new Map<string, string>();
  for (const [name, requests] of groupRequestsByPackage(walk)) {
    const settings: VersionRuleSettings = {
      scenario,
      name,
      lockfile: readPackageLock(lockfile, name),
    };
    const outcome = explainPackageVersions(settings, requests);
    for (const [requested, version] of outcome?.answers ?? []) {
      answers.set(`${name}@${requested}`, version);
    }
  }
  return answers;
}

/** The entries of a lockfile for one package, by tag or range. */
export function readPackageLock(
  lockfile: ReadonlyMap<string, string>,
  name: string,
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, version] of lockfile) {
    if (key.startsWith(`${name}@`)) entries.set(key.slice(name.length + 1), version);
  }
  return entries;
}

/**
 * Returns the outcome of the version rule for each package when no outcome depends on the
 * order of requests. `undefined` means that the README allows this build more than one result,
 * so two builds of the scenario need not be equal.
 */
export function findOrderIndependentOutcomes(
  scenario: ResolverScenario,
  walk: BuildWalk,
  compare: OutcomeComparison = "versions",
  lockfile: ReadonlyMap<string, string> = new Map(),
): Map<string, VersionRuleOutcome> | undefined {
  const outcomes = new Map<string, VersionRuleOutcome>();
  for (const [name, requests] of groupRequestsByPackage(walk)) {
    const settings: VersionRuleSettings = {
      scenario,
      name,
      lockfile: readPackageLock(lockfile, name),
    };
    const outcome = findOrderIndependentOutcome(settings, requests, compare);
    if (!outcome) return undefined;
    outcomes.set(name, outcome);
  }
  return outcomes;
}

/** What the bundle must return when it runs, as the registry and the walk say. */
export interface ExpectedBundleResult {
  total: number;
  labels: string[];
  /** The labels of all module instances, sorted. */
  trace: string[];
  /** By package name: how many modules of the bundle hold the state of the package. */
  instances: Map<string, number>;
}

/** Computes what the bundle returns from the modules of the walk: each module adds its number once for each import of it. */
export function expectBundleResult(walk: BuildWalk): ExpectedBundleResult {
  const totals = new Map<string, number>();
  const totalOf = (id: string): number => {
    const known = totals.get(id);
    if (known !== undefined) return known;
    const module = walk.modules.get(id);
    if (!module) return Number.NaN;
    // Packages depend only on later packages, and files only on files below them: no cycle.
    const total = module.imports.reduce((sum, imported) => sum + totalOf(imported), module.value);
    totals.set(id, total);
    return total;
  };
  const instances = new Map<string, number>();
  for (const module of walk.modules.values()) {
    if (module.holdsState) instances.set(module.name, (instances.get(module.name) ?? 0) + 1);
  }
  return {
    total: walk.userModuleIds.reduce((sum, id) => sum + totalOf(id), 0),
    labels: walk.userModuleIds.map((id) => walk.modules.get(id)?.exportedLabel ?? "?"),
    trace: [...walk.modules.values()].flatMap(({ label }) => label ?? []).sort(),
    instances,
  };
}

/** Counts the instances of each package in the trace of a bundle: the modules whose label says that they hold its state. */
export function countInstances(trace: readonly string[]): Map<string, number> {
  const instances = new Map<string, number>();
  for (const label of trace) {
    const [id = "", , , state] = label.split("|");
    if (state !== "state") continue;
    const name = id.slice(0, id.lastIndexOf("@"));
    instances.set(name, (instances.get(name) ?? 0) + 1);
  }
  return instances;
}

/** Compares what a bundle returned with what the oracle expects, and returns one text for each difference. */
export function checkBundleResult(walk: BuildWalk, actual: BundleResult): string[] {
  const expected = expectBundleResult(walk);
  const problems: string[] = [];
  if (actual.total !== expected.total) {
    problems.push(`the bundle computes ${actual.total}, and the registry says ${expected.total}`);
  }
  if (JSON.stringify(actual.labels) !== JSON.stringify(expected.labels)) {
    problems.push(
      `the imports of the user got ${JSON.stringify(actual.labels)}, and the registry says ${JSON.stringify(expected.labels)}`,
    );
  }
  const trace = [...actual.trace].sort();
  if (JSON.stringify(trace) !== JSON.stringify(expected.trace)) {
    const extra = trace.filter((label) => !expected.trace.includes(label));
    const missing = expected.trace.filter((label) => !trace.includes(label));
    problems.push(
      `the module instances differ: the bundle ran ${JSON.stringify(extra)} that the oracle does not expect, and did not run ${JSON.stringify(missing)}; the bundle ran ${trace.length} instances, and the oracle expects ${expected.trace.length}`,
    );
  }
  const byName = (left: [string, number], right: [string, number]) => (left[0] < right[0] ? -1 : 1);
  const instances = JSON.stringify([...countInstances(actual.trace)].sort(byName));
  const expectedInstances = JSON.stringify([...expected.instances].sort(byName));
  if (instances !== expectedInstances) {
    problems.push(
      `the bundle holds these instances of packages: ${instances}, and the oracle expects ${expectedInstances}`,
    );
  }
  return problems;
}

/**
 * Reports whether a `require()` of the build may get published files in one build and the
 * CommonJS view of a CDN build in another, by the order of requests alone: the package is
 * shared by the end of the build, an import of it gets a CDN build, and nothing made it shared
 * before the `require()` for certain. The README names this order dependence, and a pin
 * removes it. Properties that compare two builds skip such a scenario.
 */
export function hasOrderDependentCommonJsView(
  scenario: ResolverScenario,
  walk: BuildWalk,
): boolean {
  const shared = findSharedPackages(scenario, walk);
  const { hook } = scenario;
  return walk.requests.some(({ commonJs, version }) => {
    if (!commonJs || !shared.has(version.name) || isSharedWhenRequested(scenario, version)) {
      return false;
    }
    const hookMode = hook?.kind === "mode" && hook.package === version.name ? hook.mode : undefined;
    return planRequest(scenario, version.name, false, hookMode).mode === "build";
  });
}

/** The packages that the README calls shared: the app and a library must use one instance of each. */
export function findSharedPackages(scenario: ResolverScenario, walk: BuildWalk): Set<string> {
  const shared = new Set<string>(Object.keys(scenario.options.versions));
  for (const userImport of scenario.imports) shared.add(userImport.name);
  if (scenario.options.packageJson) {
    for (const dependencies of Object.values(scenario.projectPackageJson)) {
      for (const name of Object.keys(dependencies)) {
        if (readProjectRange(scenario, name) !== undefined) shared.add(name);
      }
    }
  }
  // A package that the build requests as published files makes its peer dependencies shared.
  for (const request of walk.requests) {
    if (request.plan.mode !== "published" && !request.replacedByPublishedFiles) continue;
    const version = findVersion(scenario.registry, request.version.name, request.version.actual);
    for (const peer of Object.keys(version?.manifest.peerDependencies ?? {})) shared.add(peer);
  }
  return shared;
}

/** The versions of each package in a walk, sorted. */
export function readPackageVersions(walk: BuildWalk): Map<string, string[]> {
  const versions = new Map<string, Set<string>>();
  for (const { version } of walk.requests) {
    versions.set(version.name, (versions.get(version.name) ?? new Set()).add(version.actual));
  }
  return new Map([...versions].map(([name, found]) => [name, [...found].sort()]));
}

/** Whether a version is what a tag, a range, or an exact version asks for. */
function isAnswerTo(scenario: ResolverScenario, name: string, requested: string, version: string) {
  if (isExactVersion(requested)) return requested === version;
  if (semverValidRange(requested) !== null) return satisfiesRange(version, requested);
  return resolveRegistryVersion(scenario.registry, name, requested) === version;
}

/**
 * Reports whether the README lets a `versions` pin of an exact version apply to a request: to
 * every import in a file of the user and to a peer dependency, to a regular dependency whose
 * range allows the major version of the pin, and to a URL in a CDN build whose version allows
 * it, or whose package declares a range that the pin satisfies. A version from the hook wins
 * over a pin, and a file that a build names by path stays as written.
 */
export function pinAppliesToRequest(request: VersionRequest, pin: string): boolean {
  if (request.hookVersion !== undefined) return false;
  if (request.origin === "user-file") return true;
  if (request.origin === "build-file") return request.written === pin;
  if (request.origin === "published-file") {
    const { declared } = request;
    return declared === undefined || declared.peer || allowsPinLine(declared.range, pin);
  }
  const requested = request.depsVersion ?? request.written ?? "latest";
  if (pin === requested || allowsPinLine(requested, pin)) return true;
  const { importerDeclared } = request;
  return (
    isExactVersion(requested) &&
    importerDeclared !== undefined &&
    semverValidRange(importerDeclared) !== null &&
    satisfiesRange(pin, importerDeclared)
  );
}

/**
 * What a request asks for after the pin rules, when no other request is looked at: a pin that
 * is a tag or a range means what the registry answers for it.
 */
function readRequestedVersion(scenario: ResolverScenario, request: VersionRequest): string {
  const { name } = request;
  if (request.hookVersion !== undefined) return request.hookVersion;
  if (request.origin === "build-file") return request.written ?? request.actual;
  const pin = scenario.options.versions[name];
  if (request.origin === "user-file") {
    return pin ?? request.written ?? request.projectRange ?? "latest";
  }
  const pinned =
    pin === undefined || isExactVersion(pin)
      ? pin
      : (resolveRegistryVersion(scenario.registry, name, pin) ?? pin);
  if (request.origin === "published-file") {
    const { declared } = request;
    if (pin === undefined || pinned === undefined) return declared?.range ?? "latest";
    if (declared === undefined || declared.peer) return pin;
    return allowsPinLine(declared.range, pinned) ? pin : declared.range;
  }
  const requested = request.depsVersion ?? request.written ?? "latest";
  if (pin === undefined || pinned === undefined || pin === requested) return requested;
  const { importerDeclared } = request;
  const applies =
    pinned === requested ||
    allowsPinLine(requested, pinned) ||
    (isExactVersion(requested) &&
      isExactVersion(pinned) &&
      importerDeclared !== undefined &&
      semverValidRange(importerDeclared) !== null &&
      satisfiesRange(pinned, importerDeclared));
  return applies ? pin : requested;
}

/**
 * Reports whether one request can have a version, whatever the other requests of the build are:
 * the version is what the request asks for, or, for an exact version in a URL of a CDN build,
 * a version that this request can share.
 */
export function requestAccepts(
  scenario: ResolverScenario,
  request: VersionRequest,
  version: string,
): boolean {
  const requested = readRequestedVersion(scenario, request);
  const chosenByCdn = request.origin === "build-url" && request.hookVersion === undefined;
  if (!chosenByCdn || !isExactVersion(requested)) {
    return isAnswerTo(scenario, request.name, requested, version);
  }
  if (isOnSameReleaseLine(version, requested)) return true;
  const { importerDeclared } = request;
  return (
    importerDeclared !== undefined &&
    semverValidRange(importerDeclared) !== null &&
    satisfiesRange(version, importerDeclared)
  );
}

/**
 * The version that one request brings into a build that has no version of the package yet: the
 * exact version that it names, or the answer of the CDN to its tag or range. `undefined` when
 * the registry has no answer.
 */
export function readVersionThatRequestBrings(
  scenario: ResolverScenario,
  request: VersionRequest,
): string | undefined {
  const requested = readRequestedVersion(scenario, request);
  return resolveRegistryVersion(scenario.registry, request.name, requested);
}

/** Tests a version against a range with the meaning that the version rule uses. */
export function versionSatisfies(version: string, range: string): boolean {
  return satisfiesRange(version, range);
}
