import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";

import { CdnImportsError } from "../../src/core/context/plugin-messages";
import { createPropertyRunner, describeThrown, failWith } from "./resolver-harness";
import type { BuildWalk } from "./resolver-oracle";
import { allowsPinLine, walkBuild } from "./resolver-oracle";
import { isDocumentedWarning, readDuplicateReport } from "./resolver-reports";
import type { ResolverScenario, ScenarioBuild } from "./resolver-scenario";
import { buildScenario, runBundle } from "./resolver-scenario";
import type { CdnRequestRecord } from "./synthetic-cdn";
import { CDN_HOSTS } from "./synthetic-cdn";
import { isExactVersion, resolveRegistryVersion } from "./synthetic-registry";

const property = createPropertyRunner();

/** The tags, ranges, and versions that the requests of a build can ask a CDN about, as `name@requested`. */
function readRequestedVersions(scenario: ResolverScenario, walk: BuildWalk): Set<string> {
  const requested = new Set<string>();
  for (const { version } of walk.requests) {
    const candidates = [
      scenario.options.versions[version.name],
      version.written,
      version.declared?.range,
      version.projectRange,
      version.depsVersion,
      version.hookVersion,
      "latest",
    ];
    for (const candidate of candidates) {
      if (candidate !== undefined) requested.add(`${version.name}@${candidate}`);
    }
  }
  return requested;
}

function isOnAnotherReleaseLine(version: string, other: string): boolean {
  const major = semverMajor(version);
  if (major !== semverMajor(other)) return true;
  // Below 1.0.0 the minor version is the line.
  return major === 0 && semverMinor(version) !== semverMinor(other);
}

/** The exact versions whose `package.json` the README lets a build request, as `name@version`. */
function readManifestsOfExactVersions(scenario: ResolverScenario, walk: BuildWalk): Set<string> {
  const manifests = new Set<string>();
  const versionsInBuild = new Map<string, Set<string>>();
  for (const { version } of walk.requests) {
    versionsInBuild.set(
      version.name,
      (versionsInBuild.get(version.name) ?? new Set()).add(version.actual),
    );
  }
  for (const request of walk.requests) {
    const { version } = request;
    // Published files need the `package.json` of the exact version, for the entry fields.
    if (request.plan.mode === "published" || request.replacedByPublishedFiles) {
      manifests.add(`${version.name}@${version.actual}`);
    }
    // A URL in a CDN build names an exact version. The plugin reads the range that the package
    // of the build declares only when the pin, or a version that the build has, is on another
    // major version than the version in the URL.
    const named = version.depsVersion ?? version.written;
    if (version.origin !== "build-url" || named === undefined || !isExactVersion(named)) continue;
    const pin = scenario.options.versions[version.name];
    const pinned =
      pin === undefined ? undefined : resolveRegistryVersion(scenario.registry, version.name, pin);
    const others = versionsInBuild.get(version.name) ?? [];
    // The pin uses the pin rule of the README, which has the open question about a prerelease
    // (finding "prerelease-pin-line"): the line of `1.0.0` starts above `1.0.0-beta.1`.
    const pinOnAnotherLine =
      pinned !== undefined && isExactVersion(pinned) && !allowsPinLine(named, pinned);
    if (
      pinOnAnotherLine ||
      [...others].some((other) => isExactVersion(other) && isOnAnotherReleaseLine(other, named))
    ) {
      manifests.add(version.importer);
    }
  }
  return manifests;
}

function checkRequests(
  scenario: ResolverScenario,
  build: ScenarioBuild,
  walk: BuildWalk,
): string[] {
  const problems: string[] = [];
  const requestedVersions = readRequestedVersions(scenario, walk);
  const exactManifests = readManifestsOfExactVersions(scenario, walk);
  const byUrl = new Map<string, CdnRequestRecord[]>();
  for (const record of build.requests)
    byUrl.set(record.url, [...(byUrl.get(record.url) ?? []), record]);

  for (const [url, records] of byUrl) {
    const [record] = records;
    if (!record) continue;
    if (record.kind === "unknown") {
      problems.push(`${url} is no URL of a package on a CDN`);
      continue;
    }
    if (record.requested === undefined) {
      problems.push(`${url} names no version`);
      continue;
    }
    // fetch follows a redirect of the CDN by itself, and the plugin tries a 503 again.
    const followed = records.filter(({ followsRedirect }) => followsRedirect).length;
    const overloaded = records.filter((found) => found.overloaded).length;
    if (records.length - followed - overloaded > 1) {
      problems.push(
        `${url} is requested ${records.length - followed} times, with ${overloaded} retries`,
      );
    }
    if (records.length === followed) continue;

    const host = new URL(url).host;
    const asked = `${record.name ?? ""}@${record.requested}`;
    if (record.kind === "manifest") {
      if (host === CDN_HOSTS.unpkgBuilds)
        problems.push(`${url} is no package.json: esm.unpkg.com serves a module there`);
      if (isExactVersion(record.requested)) {
        if (!exactManifests.has(asked))
          problems.push(`${url} is requested, and the build needs no package.json of ${asked}`);
      } else if (!requestedVersions.has(asked)) {
        problems.push(`${url} is requested, and no import asks for ${asked}`);
      }
      continue;
    }
    if (!isExactVersion(record.requested)) problems.push(`${url} names a tag or a range`);
    const esmShPackageUrl =
      host === CDN_HOSTS.esm &&
      record.kind === "build" &&
      !/\/(?:es\d{4}|esnext|node)\/[^/]+\.mjs$/u.test(new URL(url).pathname);
    if (esmShPackageUrl && !new URL(url).searchParams.has("target")) {
      problems.push(`${url} is an esm.sh build URL without a target`);
    }
  }
  return problems;
}

// Property 10. Requests are bounded, and none lacks a version.
//
// - Every request names a package and a version, and only a `package.json` request names a tag
//   or a range.
// - The plugin requests no URL twice in a build. The CDN model answers 503 one time for one
//   package in some scenarios: the README documents that retry.
// - A `package.json` is requested for a tag or range that an import asks for, for an exact
//   version that is in the bundle as published files, and for the package of a CDN build
//   whose URL names a dependency. The README documents each of them.
// - Every esm.sh build URL names a target.
property(
  "requests are bounded and never unversioned",
  {
    prepare: (raw) => ({ ...raw, duplicates: "warn" }),
    faults: ({ overloadedOnce }) => ({ overloadedOnce }),
  },
  async (run) => {
    const { scenario, faults, directory, cdn } = run;
    cdn.serve(scenario.registry, faults);
    const build = await buildScenario(scenario, directory, cdn);
    if (!build.ok || !build.metafile) {
      failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
      return;
    }
    const walk = walkBuild(scenario, build.metafile);
    failWith(walk.problems, run, build);
    failWith(checkRequests(scenario, build, walk), run, build);
  },
);

const CRASH_TEXT =
  /TypeError|ReferenceError|RangeError|SyntaxError|Cannot read propert|is not a function|is not iterable|is not defined|\[object Object\]|Invalid URL|Maximum call stack/u;

// Property 11. No crash. For any generated input, with CDNs that cannot build a package, give
// no version for a tag, or are overloaded, the build succeeds or fails with an error that
// names a package or a URL. It never fails with a TypeError, and no promise of the plugin is
// rejected without a handler. Every warning is one that the README documents.
property(
  "a build succeeds or fails with an error that names a package or a URL",
  { faults: (raw) => raw },
  async (run) => {
    const { scenario, faults, directory, cdn } = run;
    cdn.serve(scenario.registry, faults);
    const build = await buildScenario(scenario, directory, cdn);
    const names = scenario.registry.packages.map(({ name }) => name);
    const problems: string[] = [];

    for (const rejection of build.unhandledRejections) {
      problems.push(`a promise was rejected and nothing handled it: ${describeThrown(rejection)}`);
    }
    for (const { text, detail } of build.errors) {
      if (
        CRASH_TEXT.test(text) ||
        // The plugin's own errors (`CdnImportsError`, `CdnRequestError`) are expected
        // failures with a message for the user. Any other subclass of Error is a crash.
        (detail instanceof Error &&
          !(detail instanceof AggregateError) &&
          !(detail instanceof CdnImportsError) &&
          detail.name !== "Error")
      ) {
        problems.push(`the build fails with a crash: ${text}`);
      } else if (!text.includes("https://") && !names.some((name) => text.includes(name))) {
        problems.push(`the build fails with an error that names no package and no URL: ${text}`);
      }
    }
    // With `mode: "cdn-build"`, jsDelivr's module that throws stays in the bundle, with a warning.
    const holdsStub = build.warnings.some(({ text }) => text.includes("error stub"));
    for (const { text, pluginName } of build.warnings) {
      if (isDocumentedWarning(text)) continue;
      // esbuild itself sees that jsDelivr's module that throws exports nothing.
      if (holdsStub && pluginName === "" && text.includes("has no exports")) continue;
      problems.push(`a warning that the README does not document: ${text}`);
    }

    const faultless =
      faults.failedBuilds.size + faults.unreadableManifests.size + faults.overloadedOnce.size === 0;
    if (faultless && !build.ok) {
      const onlyDuplicates =
        scenario.options.duplicates === "error" &&
        build.errors.every(({ text }) => readDuplicateReport(text) !== undefined);
      if (!onlyDuplicates) problems.push("the build fails, and the CDNs have no fault");
    }
    if (build.ok && build.output !== undefined) {
      try {
        await runBundle(build.output);
      } catch (error) {
        const stubThrew = holdsStub && describeThrown(error).includes("Failed to bundle");
        if (!stubThrew) problems.push(`the bundle throws when it runs: ${describeThrown(error)}`);
      }
    }
    failWith(problems, run, build);
  },
);
