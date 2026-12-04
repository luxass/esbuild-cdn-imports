import { Buffer } from "node:buffer";

import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, beforeAll } from "vitest";

import type {
  ResolutionSettings,
  SyntheticDependency,
  SyntheticRegistry,
  SyntheticVersion,
} from "./synthetic-registry";
import {
  findPackage,
  findPublishedFile,
  findVersion,
  isExactVersion,
  moduleLabel,
  renderModule,
  renderPublishedFile,
  resolveRegistryVersion,
  selectHashImport,
  selectPublishedEntry,
} from "./synthetic-registry";

// A model of the three CDNs that serves one synthetic registry. It reproduces what the plugin
// relies on, as the README and the CDN research describe it, and nothing else:
//
// - `package.json` of a tag or range answers with the manifest of the exact version: jsDelivr
//   directly, esm.sh and unpkg.com by a redirect to the exact URL.
// - A published file is served by its path. esm.sh serves it only with `?raw`.
// - A CDN build is one ES module that holds the entry of a package, or of a subpath, and the
//   files that the entry imports by path. It imports the dependencies by URL, each CDN in its
//   own way; `writeBuildImport` has the three forms.
// - What does not exist answers 404, and a build that the CDN cannot make answers as the
//   research lists it for each CDN.
//
// The model shares no code with the plugin. `test/fuzz/README.md` lists where it is simpler
// than a real CDN.

/** The value of the plugin's `cdn` option for each modelled CDN. */
export type SyntheticCdnName = "esm" | "jsdelivr" | "unpkg";

/** The hosts of the model. UNPKG has one host for published files and one for builds. */
export const CDN_HOSTS = {
  esm: "esm.sh",
  jsdelivr: "cdn.jsdelivr.net",
  unpkg: "unpkg.com",
  unpkgBuilds: "esm.unpkg.com",
} as const;

/** The build settings that a request can carry and that the model reads. */
export interface CdnBuildSettings {
  target?: string;
  conditions?: string[];
  /** Entries such as `lib-a@1.2.0`. */
  deps?: string[];
}

/** One import of a dependency in a CDN build. */
export interface CdnBuildImport {
  /** The specifier as the build writes it. */
  specifier: string;
  dependency: SyntheticDependency;
  /**
   * `package-url` names the package, so the plugin requests it by the package's own plan.
   * `build-file` names one file of a build by path, which the plugin uses as written.
   */
  type: "package-url" | "build-file";
  /** The version, range, or tag in the specifier. */
  requested: string;
}

/** One CDN build: which files of the package it holds, and how it names the dependencies. */
export interface CdnBuild {
  cdn: SyntheticCdnName;
  version: SyntheticVersion;
  /** `""` or `"/feature"`. */
  subpath: string;
  /** The settings that the build was made with, which can differ from those of the request. */
  settings: Required<CdnBuildSettings>;
  /** The entry file that the CDN selected. */
  entry: string;
  /** The files that the build holds: the entry and all that it imports by path. */
  files: string[];
  /** The sum of the numbers of those files. */
  value: number;
  /** Whether one of the files holds the state of the package, so that this build is an instance of it. */
  holdsState: boolean;
  label: string;
  imports: CdnBuildImport[];
}

/** How a CDN says that it cannot make a build. `error` is status 500, which the plugin tries three times. */
export type BuildFailureKind = "stub" | "not-found" | "error";

/** What goes wrong on the CDNs in one scenario. Without faults, every request for something that exists succeeds. */
export interface CdnFaults {
  /** By `name@version`: the CDNs cannot build this version. jsDelivr answers `stub` with status 200; the others answer it with 404. */
  failedBuilds: Map<string, BuildFailureKind>;
  /**
   * By package name: the CDNs give no exact version for a tag or range of this package. The
   * `package.json` of the tag or range answers 404, or a manifest without `version`. Files and
   * builds of the tag or range are still served.
   */
  unreadableManifests: Map<string, "not-found" | "no-version">;
  /** Package names whose first request in a build answers 503 before the CDN answers normally. */
  overloadedOnce: Set<string>;
}

/** No faults. */
export function noCdnFaults(): CdnFaults {
  return { failedBuilds: new Map(), unreadableManifests: new Map(), overloadedOnce: new Set() };
}

/** One request that the model answered. */
export interface CdnRequestRecord {
  url: string;
  status: number;
  /** The absolute URL that a redirect response names. */
  redirectedTo?: string;
  /** Whether fetch made this request to follow a redirect of the model; the plugin did not ask for it itself. */
  followsRedirect: boolean;
  /** What the URL asks for; `unknown` is a host or a path that no CDN of the model has. */
  kind: "manifest" | "published-file" | "build" | "unknown";
  /** The package name in the URL. */
  name?: string;
  /** The version, tag, or range in the URL, decoded; `undefined` when the URL names none. */
  requested?: string;
  /** Whether the model answered with status 503 for a package that is overloaded once. */
  overloaded?: boolean;
}

function sortedUnique(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort();
}

/** The settings that a CDN applies to a build of one package, from the settings of the request. */
function applyBuildSettings(
  cdn: SyntheticCdnName,
  version: SyntheticVersion,
  settings: CdnBuildSettings,
): Required<CdnBuildSettings> {
  // jsDelivr builds take no settings. esm.unpkg.com keeps one build for each path: a build
  // that it made earlier, with no settings, answers every later request.
  if (cdn === "jsdelivr" || (cdn === "unpkg" && version.unpkgServesStoredBuild)) {
    return { target: "", conditions: [], deps: [] };
  }
  // es2022 is the default target of both CDNs. esm.sh writes it into the path of a build
  // file, and esm.unpkg.com leaves it out of the URL of a build.
  const target = settings.target ?? "es2022";
  return {
    target: cdn === "unpkg" && target === "es2022" ? "" : target,
    conditions: sortedUnique(settings.conditions),
    // esm.sh drops an entry that names the package itself.
    deps: sortedUnique(settings.deps).filter((entry) => !entry.startsWith(`${version.name}@`)),
  };
}

function writeBuildVariant(settings: Required<CdnBuildSettings>): string {
  const parts = [settings.target];
  if (settings.conditions.length > 0) parts.push(`conditions=${settings.conditions.join(",")}`);
  if (settings.deps.length > 0) parts.push(`deps=${settings.deps.join(",")}`);
  return parts.filter((part) => part !== "").join(";");
}

/** The label of the module of a CDN build in the trace: the CDN, and the settings that the build was made with. */
export function buildLabel(
  cdn: SyntheticCdnName,
  version: SyntheticVersion,
  settings: Required<CdnBuildSettings>,
  entry: string,
  holdsState: boolean,
): string {
  const variant = writeBuildVariant(settings);
  const served = `build:${cdn}${variant === "" ? "" : `:${variant}`}`;
  return moduleLabel(version, served, entry, holdsState);
}

/** The settings in the path of an esm.sh build file: `X-` and the base64url text of `c<conditions>` and `d<deps>`, one on each line. */
function writeEsmShSettingsSegment(settings: Required<CdnBuildSettings>): string {
  const lines: string[] = [];
  if (settings.conditions.length > 0) lines.push(`c${settings.conditions.join(",")}`);
  if (settings.deps.length > 0) lines.push(`d${settings.deps.join(",")}`);
  if (lines.length === 0) return "";
  return `X-${Buffer.from(lines.join("\n")).toString("base64url")}/`;
}

function readEsmShSettingsSegment(encoded: string | undefined): CdnBuildSettings {
  const settings: CdnBuildSettings = {};
  if (encoded === undefined) return settings;
  for (const line of Buffer.from(encoded, "base64url").toString("utf8").split("\n")) {
    if (line.startsWith("c")) settings.conditions = line.slice(1).split(",");
    if (line.startsWith("d")) settings.deps = line.slice(1).split(",");
  }
  return settings;
}

/** The path of the esm.sh build file of a package or a subpath, such as `/lib-a@1.0.0/es2022/lib-a.mjs`. */
export function writeEsmShBuildFilePath(
  name: string,
  version: string,
  subpath: string,
  settings: Required<CdnBuildSettings>,
): string {
  const file = subpath === "" ? (name.split("/").at(-1) ?? name) : subpath.slice(1);
  return `/${name}@${version}/${writeEsmShSettingsSegment(settings)}${settings.target}/${file}.mjs`;
}

function writeSettingsQuery(settings: Required<CdnBuildSettings>): string {
  const query: string[] = [];
  if (settings.conditions.length > 0) query.push(`conditions=${settings.conditions.join(",")}`);
  if (settings.deps.length > 0) query.push(`deps=${settings.deps.join(",")}`);
  if (settings.target !== "") query.push(`target=${settings.target}`);
  return query.length === 0 ? "" : `?${query.join("&")}`;
}

/**
 * The exact version of a dependency that a CDN wrote into a build: the answer to the declared
 * range at the moment when the CDN made the build. A build that would be older than every
 * version that satisfies the range was made when the first such version was published. So a
 * later release never changes a build.
 */
function bakeDependencyVersion(
  registry: SyntheticRegistry,
  version: SyntheticVersion,
  name: string,
  range: string,
): string {
  const moments = (findPackage(registry, name)?.versions ?? [])
    .map(({ publishedAt }) => publishedAt)
    .sort((left, right) => left - right);
  for (const moment of [version.builtAt, ...moments]) {
    const answer = resolveRegistryVersion(registry, name, range, moment + 1);
    if (answer !== undefined) return answer;
  }
  return range;
}

/**
 * Writes the import of one dependency as each CDN writes it into a build:
 *
 * - jsDelivr: `/npm/<name>@<exact>/+esm`, with the exact version that was the newest when it
 *   made the build.
 * - esm.unpkg.com: the absolute URL `https://esm.unpkg.com/<name>@<exact>`, with the exact
 *   version of that moment too, or the version that `deps` names.
 * - esm.sh: `/<name>@<range>?target=…` with the range that the manifest declares, so that the
 *   range is resolved by whoever requests it. A dependency that `deps` names, and one that
 *   esm.sh resolved itself, is a build file path with an exact version.
 */
function writeBuildImport(
  registry: SyntheticRegistry,
  cdn: SyntheticCdnName,
  version: SyntheticVersion,
  settings: Required<CdnBuildSettings>,
  dependency: SyntheticDependency,
): CdnBuildImport {
  const range = dependency.range ?? "latest";
  const baked = bakeDependencyVersion(registry, version, dependency.name, range);
  const named = settings.deps
    .find((entry) => entry.startsWith(`${dependency.name}@`))
    ?.slice(dependency.name.length + 1);
  const { name, subpath } = dependency;

  if (cdn === "jsdelivr") {
    return {
      specifier: `/npm/${name}@${baked}${subpath}/+esm`,
      dependency,
      type: "package-url",
      requested: baked,
    };
  }
  if (cdn === "unpkg") {
    const requested = named ?? baked;
    return {
      specifier: `https://${CDN_HOSTS.unpkgBuilds}/${name}@${requested}${subpath}${writeSettingsQuery(settings)}`,
      dependency,
      type: "package-url",
      requested,
    };
  }
  if (named !== undefined || dependency.esmShNamesBuildFile) {
    const requested = named ?? baked;
    // The file is built with the settings of the build that names it, without the entry of
    // `deps` that names the file's own package.
    const fileSettings = {
      ...settings,
      deps: settings.deps.filter((entry) => !entry.startsWith(`${name}@`)),
    };
    return {
      specifier: writeEsmShBuildFilePath(name, requested, subpath, fileSettings),
      dependency,
      type: "build-file",
      requested,
    };
  }
  // esm.sh writes a space in a range as %20 and leaves the other characters as they are.
  return {
    specifier: `/${name}@${range.replaceAll(" ", "%20")}${subpath}${writeSettingsQuery(settings)}`,
    dependency,
    type: "package-url",
    requested: range,
  };
}

/**
 * Describes the build that a CDN serves for a package or a subpath of it: the entry that the
 * CDN selects with its own settings, the files that the entry imports by path, and the imports
 * of the dependencies. `undefined` means that the package has no entry for the build, which a
 * CDN answers with status 404.
 */
export function describeCdnBuild(
  registry: SyntheticRegistry,
  cdn: SyntheticCdnName,
  version: SyntheticVersion,
  subpath: string,
  requestSettings: CdnBuildSettings,
): CdnBuild | undefined {
  const settings = applyBuildSettings(cdn, version, requestSettings);
  // A CDN build is an ES module for a browser, unless the target is Node.
  const resolution: ResolutionSettings = {
    commonJs: false,
    platform: settings.target === "node" ? "node" : "browser",
    conditions: settings.conditions.length > 0 ? settings.conditions : undefined,
  };
  const entry = selectPublishedEntry(version, subpath, resolution);
  if (entry === undefined) return undefined;

  const files: string[] = [];
  const dependencies = new Map<string, SyntheticDependency>();
  const addDependency = (written: string) => {
    const dependency = version.dependencies.find((candidate) => candidate.written === written);
    if (dependency) dependencies.set(dependency.name + dependency.subpath, dependency);
  };
  const addFile = (path: string) => {
    const file = version.files.get(path);
    if (!file || files.includes(path)) return;
    files.push(path);
    for (const fileImport of file.imports) {
      if (fileImport.type === "package") addDependency(fileImport.written);
      else if (fileImport.type === "relative") {
        const target = findPublishedFile(version, fileImport.target, resolution);
        if (target !== undefined) addFile(target);
      } else {
        const target = selectHashImport(version, fileImport.written, resolution);
        if (target && "file" in target) addFile(target.file);
        else if (target) addDependency(fileImport.written);
      }
    }
  };
  addFile(entry);

  const included = files.flatMap((path) => version.files.get(path) ?? []);
  const holdsState = included.some((file) => file.holdsState);
  return {
    cdn,
    version,
    subpath,
    settings,
    entry,
    files,
    value: included.reduce((sum, file) => sum + file.value, 0),
    holdsState,
    label: buildLabel(cdn, version, settings, entry, holdsState),
    imports: [...dependencies.values()].map((dependency) =>
      writeBuildImport(registry, cdn, version, settings, dependency),
    ),
  };
}

function renderBuild(build: CdnBuild): string {
  return renderModule(
    "esm",
    build.label,
    build.value,
    build.imports.map((buildImport) => buildImport.specifier),
  );
}

const PACKAGE_PATH = /^\/((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?(\/.*)?$/u;
const ESM_SH_BUILD_FILE = /^\/(?:X-([\w-]+)\/)?(es\d{4}|esnext|node|deno|denonext)\/(.+)\.mjs$/u;

function text(body: string, status = 200): Response {
  return new HttpResponse(body, { status, headers: { "content-type": "text/plain" } });
}

function javaScript(body: string): Response {
  return new HttpResponse(body, { headers: { "content-type": "application/javascript" } });
}

/** The state of the model for one scenario. */
interface CdnState {
  registry: SyntheticRegistry;
  faults: CdnFaults;
  /** Packages that have answered 503 already. */
  overloadedAnswered: Set<string>;
}

type Answer = Pick<CdnRequestRecord, "kind" | "name" | "requested" | "overloaded"> & {
  response: Response;
};

function readBuildSettings(query: URLSearchParams): CdnBuildSettings {
  const list = (key: string) => query.get(key)?.split(",").filter(Boolean);
  return {
    target: query.get("target") ?? undefined,
    conditions: list("conditions"),
    deps: list("deps"),
  };
}

function answerManifest(
  state: CdnState,
  name: string,
  requested: string,
  exact: string | undefined,
  redirect: ((exact: string) => string) | undefined,
): Response {
  const fault = isExactVersion(requested) ? undefined : state.faults.unreadableManifests.get(name);
  if (fault === "not-found")
    return text(`Couldn't find the requested release version ${requested}.`, 404);
  const version = exact === undefined ? undefined : findVersion(state.registry, name, exact);
  if (!version) return text(`Couldn't find the requested release version ${requested}.`, 404);
  if (fault === "no-version") {
    const { version: _version, ...withoutVersion } = version.manifest;
    return HttpResponse.json(withoutVersion);
  }
  if (redirect && requested !== exact) return HttpResponse.redirect(redirect(version.version), 302);
  return HttpResponse.json(version.manifest);
}

// A 404 for a published file has no body. A real CDN writes a line of text there, but the body
// of a response that MSW mocks never settles `cancel()`, which the plugin awaits when it looks
// for a file with an omitted extension. The offline tests serve the same empty 404.
function fileNotFound(): Response {
  return new HttpResponse(null, { status: 404 });
}

function answerPublishedFile(
  version: SyntheticVersion | undefined,
  path: string,
  requested: string | undefined,
  redirect: ((exact: string) => string) | undefined,
): Response {
  if (!version) return fileNotFound();
  if (redirect && requested !== version.version) {
    return HttpResponse.redirect(redirect(version.version), 302);
  }
  const nested = version.nestedManifests.get(path);
  if (nested) return HttpResponse.json(nested);
  const file = version.files.get(path);
  if (!file) return fileNotFound();
  return javaScript(renderPublishedFile(version, file));
}

function answerFailedBuild(
  cdn: SyntheticCdnName,
  version: SyntheticVersion,
  failure: BuildFailureKind,
): Response {
  if (failure === "error") {
    if (cdn === "unpkg") return text("Internal Server Error", 500);
    if (cdn === "esm") {
      return text(`could not resolve "./native.node" (imported by ${version.name})`, 500);
    }
    return text(`Failed to bundle ${version.name}@${version.version} as ESM.`, 500);
  }
  if (cdn === "jsdelivr" && failure === "stub") {
    const reason =
      'Failed to bundle using Rollup v4.62.2 and esbuild v0.28.1: the file imports an unsupported Node.js built-in module "node:child_process".';
    return javaScript(
      `/**\n * ${reason}\n * If you believe this to be an issue with jsDelivr, and not with the package itself, please open an issue at https://github.com/jsdelivr/jsdelivr\n */\n\n throw new Error(${JSON.stringify(reason)});\n`,
    );
  }
  if (cdn === "jsdelivr") return text("Couldn't find the requested file.", 404);
  if (cdn === "esm") return text("could not resolve build entry", 404);
  return HttpResponse.json(
    {
      error: {
        code: "BUILD_FAILED",
        message: `Build input not found: /build/${version.name}@${version.version}`,
      },
    },
    { status: 404 },
  );
}

function answerBuild(
  state: CdnState,
  cdn: SyntheticCdnName,
  version: SyntheticVersion | undefined,
  subpath: string,
  settings: CdnBuildSettings,
  render: (build: CdnBuild) => string,
): Response {
  if (!version) return text("version not found", 404);
  const failure = state.faults.failedBuilds.get(`${version.name}@${version.version}`);
  if (failure) return answerFailedBuild(cdn, version, failure);
  const build = describeCdnBuild(state.registry, cdn, version, subpath, settings);
  if (!build) return answerFailedBuild(cdn, version, "not-found");
  return javaScript(render(build));
}

function answerJsdelivr(state: CdnState, url: URL): Answer {
  const [, name, encoded, rest = ""] = PACKAGE_PATH.exec(url.pathname.replace(/^\/npm/u, "")) ?? [];
  if (!url.pathname.startsWith("/npm/") || !name) {
    return { kind: "unknown", response: text("Not found", 404) };
  }
  const requested = encoded === undefined ? undefined : decodeURIComponent(encoded);
  // jsDelivr answers a tag or a range itself, with no redirect. A URL without a version means "latest".
  const exact = resolveRegistryVersion(state.registry, name, requested ?? "latest");
  const version = exact === undefined ? undefined : findVersion(state.registry, name, exact);
  if (rest === "/package.json") {
    const response = answerManifest(state, name, requested ?? "latest", exact, undefined);
    return { kind: "manifest", name, requested, response };
  }
  if (rest.endsWith("/+esm")) {
    const subpath = rest.slice(0, -"/+esm".length);
    const banner = (build: CdnBuild) =>
      `/**\n * Bundled by jsDelivr using Rollup v4.62.2 and Terser v5.39.0.\n * Original file: /npm/${name}@${build.version.version}${build.entry}\n */\n`;
    const response = answerBuild(
      state,
      "jsdelivr",
      version,
      subpath,
      {},
      (build) => banner(build) + renderBuild(build),
    );
    return { kind: "build", name, requested, response };
  }
  const response = answerPublishedFile(version, rest, requested, undefined);
  return { kind: "published-file", name, requested, response };
}

function answerEsmSh(state: CdnState, url: URL): Answer {
  const [, name, encoded, rest = ""] = PACKAGE_PATH.exec(url.pathname) ?? [];
  if (!name) return { kind: "unknown", response: text("Not found", 404) };
  const requested = encoded === undefined ? undefined : decodeURIComponent(encoded);
  let exact = resolveRegistryVersion(state.registry, name, requested ?? "latest");
  // esm.sh answers a dist-tag that the package does not have with "latest".
  if (exact === undefined && requested !== undefined && /^[a-z]+$/u.test(requested)) {
    exact = resolveRegistryVersion(state.registry, name, "latest");
  }
  const version = exact === undefined ? undefined : findVersion(state.registry, name, exact);
  const redirect = (path: string) => (to: string) =>
    `https://${CDN_HOSTS.esm}/${name}@${to}${path}${url.search}`;
  if (rest === "/package.json") {
    const response = answerManifest(state, name, requested ?? "latest", exact, redirect(rest));
    return { kind: "manifest", name, requested, response };
  }
  // esm.sh serves a JSON file as it is, with or without `?raw`.
  if (url.searchParams.has("raw") || rest.endsWith(".json")) {
    const response = answerPublishedFile(version, rest, requested, redirect(rest));
    return { kind: "published-file", name, requested, response };
  }
  // A build file, such as /lib-a@1.0.0/es2022/lib-a.mjs, holds the code of the build.
  const buildFile = ESM_SH_BUILD_FILE.exec(rest);
  if (buildFile) {
    const [, encodedSettings, target, file = ""] = buildFile;
    const subpath = file === (name.split("/").at(-1) ?? name) ? "" : `/${file}`;
    const settings = { ...readEsmShSettingsSegment(encodedSettings), target };
    const response = answerBuild(state, "esm", version, subpath, settings, renderBuild);
    return { kind: "build", name, requested, response };
  }
  // A package URL answers a tag or range with status 200, and re-exports the build file of the
  // exact version.
  const response = answerBuild(
    state,
    "esm",
    version,
    rest,
    readBuildSettings(url.searchParams),
    (build) => {
      const path = writeEsmShBuildFilePath(
        name,
        build.version.version,
        build.subpath,
        build.settings,
      );
      return `/* esm.sh - ${name}@${build.version.version}${build.subpath} */\nexport * from ${JSON.stringify(path)};\nexport { default } from ${JSON.stringify(path)};\n`;
    },
  );
  return { kind: "build", name, requested, response };
}

function answerUnpkg(state: CdnState, url: URL): Answer {
  const [, name, encoded, rest = ""] = PACKAGE_PATH.exec(url.pathname) ?? [];
  if (!name) return { kind: "unknown", response: text("Not found", 404) };
  const requested = encoded === undefined ? undefined : decodeURIComponent(encoded);
  const exact = resolveRegistryVersion(state.registry, name, requested ?? "latest");
  const version = exact === undefined ? undefined : findVersion(state.registry, name, exact);
  // unpkg.com and esm.unpkg.com answer a tag or a range with a redirect to the exact version.
  const redirect = (to: string) => `https://${url.host}/${name}@${to}${rest}${url.search}`;

  if (url.host === CDN_HOSTS.unpkg) {
    if (rest === "/package.json") {
      const response = answerManifest(state, name, requested ?? "latest", exact, redirect);
      return { kind: "manifest", name, requested, response };
    }
    const response = answerPublishedFile(version, rest, requested, redirect);
    return { kind: "published-file", name, requested, response };
  }

  if (rest === "/package.json") {
    // On esm.unpkg.com this path is a module, not JSON.
    const body = `// unpkg-package:/package.json\nvar name = ${JSON.stringify(name)};\nexport { name };\n`;
    return { kind: "manifest", name, requested, response: javaScript(body) };
  }
  if (version && requested !== version.version) {
    return {
      kind: "build",
      name,
      requested,
      response: HttpResponse.redirect(redirect(version.version), 302),
    };
  }
  // The default target is not part of the URL of a build.
  if (url.searchParams.get("target") === "es2022") {
    const canonical = new URL(url);
    canonical.searchParams.delete("target");
    return { kind: "build", name, requested, response: HttpResponse.redirect(canonical.href, 302) };
  }
  const settings = readBuildSettings(url.searchParams);
  const response = answerBuild(state, "unpkg", version, rest, settings, renderBuild);
  return { kind: "build", name, requested, response };
}

function answerRequest(state: CdnState, url: URL): Answer {
  let answer: Answer;
  if (url.host === CDN_HOSTS.jsdelivr) answer = answerJsdelivr(state, url);
  else if (url.host === CDN_HOSTS.esm) answer = answerEsmSh(state, url);
  else if (url.host === CDN_HOSTS.unpkg || url.host === CDN_HOSTS.unpkgBuilds) {
    answer = answerUnpkg(state, url);
  } else return { kind: "unknown", response: HttpResponse.error() };

  const { name } = answer;
  if (
    name !== undefined &&
    state.faults.overloadedOnce.has(name) &&
    !state.overloadedAnswered.has(name)
  ) {
    state.overloadedAnswered.add(name);
    return { ...answer, overloaded: true, response: text("Service Unavailable", 503) };
  }
  return answer;
}

/** The CDN model of one test file: `serve` selects the registry, and `requests` lists what was asked since. */
export interface SyntheticCdnServer {
  /** Serves a registry with faults from now on, and starts a new request list. */
  serve(registry: SyntheticRegistry, faults?: CdnFaults): void;
  /** Starts a new request list for the next build against the same registry. */
  startBuild(): void;
  /** The requests since the last `serve` or `startBuild`, in the order in which they arrived. */
  requests(): CdnRequestRecord[];
}

/** Starts the CDN model for one test file. Every request of the process reaches it, so nothing reaches a real CDN. */
export function useSyntheticCdn(): SyntheticCdnServer {
  let state: CdnState | undefined;
  let records: CdnRequestRecord[] = [];
  // By URL: how many redirects to it fetch has yet to follow.
  let redirectsToFollow = new Map<string, number>();

  const server = setupServer(
    http.all("*", ({ request }) => {
      const url = new URL(request.url);
      const waiting = redirectsToFollow.get(url.href) ?? 0;
      if (waiting > 0) redirectsToFollow.set(url.href, waiting - 1);
      if (!state || request.method !== "GET") {
        records.push({ url: url.href, status: 0, followsRedirect: waiting > 0, kind: "unknown" });
        return HttpResponse.error();
      }
      const { response, ...described } = answerRequest(state, url);
      const location = response.headers.get("location");
      const redirectedTo = location === null ? undefined : new URL(location, url).href;
      if (redirectedTo !== undefined) {
        redirectsToFollow.set(redirectedTo, (redirectsToFollow.get(redirectedTo) ?? 0) + 1);
      }
      records.push({
        url: url.href,
        status: response.status,
        redirectedTo,
        followsRedirect: waiting > 0,
        ...described,
      });
      return response;
    }),
  );
  beforeAll(() => {
    server.listen({ onUnhandledRequest: "error" });
  });
  afterAll(() => server.close());

  const startBuild = () => {
    records = [];
    redirectsToFollow = new Map();
    state?.overloadedAnswered.clear();
  };
  return {
    serve(registry, faults = noCdnFaults()) {
      state = { registry, faults, overloadedAnswered: new Set() };
      startBuild();
    },
    startBuild,
    requests: () => [...records],
  };
}
