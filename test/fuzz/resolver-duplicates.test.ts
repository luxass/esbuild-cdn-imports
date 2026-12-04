import { stepsAround } from "./known-findings";
import type { PropertyRun } from "./resolver-harness";
import { createPropertyRunner, failWith } from "./resolver-harness";
import type { BuildWalk } from "./resolver-oracle";
import {
  findOrderIndependentOutcomes,
  hasOrderDependentCommonJsView,
  findSharedPackages,
  groupRequestsByPackage,
  parseModuleId,
  pinAppliesToRequest,
  readPackageVersions,
  readVersionThatRequestBrings,
  requestAccepts,
  versionSatisfies,
  walkBuild,
} from "./resolver-oracle";
import { readDuplicateReports } from "./resolver-reports";
import type { RawScenario, ResolverScenario, ScenarioBuild } from "./resolver-scenario";
import { buildScenario, createPluginOptions, readCdnModuleIds } from "./resolver-scenario";
import { findPackage, isExactVersion, resolveRegistryVersion } from "./synthetic-registry";

const property = createPropertyRunner();

function walkOf(run: PropertyRun, scenario: ResolverScenario, build: ScenarioBuild): BuildWalk {
  if (!build.ok || !build.metafile) {
    failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
    throw new Error("unreachable");
  }
  const walk = walkBuild(scenario, build.metafile);
  failWith(walk.problems, run, build);
  return walk;
}

// Property 4. One package gets one version, unless two requests cannot share one.
//
// - If the bundle holds two versions of a package, then no version that a request brings into
//   the build suits every request for it, or the outcome depends on the order of the requests,
//   as the README's section "The order of requests" says it can. `CDN_FUZZ_STRICT` with
//   `order-gives-two-versions` tests the rule as the README states it: no version of the
//   registry suits every request.
// - Two versions of a shared package are reported, and the report names two versions that the
//   bundle holds. Two versions of any other package are not reported.
// - With the pin that the report suggests, the bundle holds one version, unless a request does
//   not allow that pin. The plugin then says so.
property(
  "one version per package unless requests conflict, and a report for a shared package",
  { prepare: (raw) => ({ ...raw, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    const walk = walkOf(run, scenario, build);
    const versions = readPackageVersions(walk);
    const requests = groupRequestsByPackage(walk);
    const shared = findSharedPackages(scenario, walk);
    const reports = readDuplicateReports(build.warnings);
    const problems: string[] = [];

    for (const [name, found] of versions) {
      const versionReports = reports.filter(
        (report) => report.name === name && (report.kind === "versions" || report.kind === "pin"),
      );
      const [report] = versionReports;
      if (versionReports.length > 1)
        problems.push(`${name} has ${versionReports.length} reports of two versions`);
      if (report?.kind === "pin" && scenario.options.versions[name] === undefined) {
        problems.push(
          `a warning says that a pin of ${name} does not apply, and ${name} has no pin`,
        );
      }
      if (found.length < 2) {
        if (report?.kind === "versions") {
          problems.push(
            `the bundle holds one version of ${name}, and a report names two: ${report.text}`,
          );
        }
        continue;
      }

      // The README lets the version depend on the order of requests, and a request shares only
      // a version that the build already has. So two versions are accepted when another order
      // of the same requests gives another result, and when no request brings the version
      // that suits all of them into the build.
      const ofPackage = requests.get(name) ?? [];
      const literal = !stepsAround("order-gives-two-versions");
      const candidates = literal
        ? (findPackage(scenario.registry, name)?.versions ?? []).map(({ version }) => version)
        : ofPackage.flatMap((request) => readVersionThatRequestBrings(scenario, request) ?? []);
      const suitsAll = candidates.find((version) =>
        ofPackage.every((request) => requestAccepts(scenario, request, version)),
      );
      const sameInEveryOrder = findOrderIndependentOutcomes(scenario, walk) !== undefined;
      if (suitsAll !== undefined && (sameInEveryOrder || literal)) {
        problems.push(
          `the bundle holds ${found.join(" and ")} of ${name}, and ${suitsAll} suits every request for it${sameInEveryOrder ? "; no order of the requests gives another result" : ""}`,
        );
      }

      if (!shared.has(name)) {
        if (report)
          problems.push(`${name} is no shared package, and the build reports it: ${report.text}`);
        continue;
      }
      if (!report) {
        problems.push(
          `the bundle holds ${found.join(" and ")} of the shared package ${name}, and no report names it`,
        );
        continue;
      }
      if (report.kind !== "versions") continue;
      const [first = "", second = ""] = report.versions;
      if (first === second || !found.includes(first) || !found.includes(second)) {
        problems.push(
          `the report names ${first} and ${second} of ${name}, and the bundle holds ${found.join(", ")}`,
        );
      }
      if (report.suggestedPin === undefined) {
        problems.push(`the report of ${name} names no pin: ${report.text}`);
        continue;
      }

      // Build again with the pin that the report suggests.
      const pin = report.suggestedPin;
      const pinned: ResolverScenario = {
        ...scenario,
        options: { ...scenario.options, versions: { ...scenario.options.versions, [name]: pin } },
      };
      const rebuilt = await buildScenario(pinned, directory, cdn, createPluginOptions(pinned));
      const pinnedWalk = walkOf(run, pinned, rebuilt);
      const pinnedVersions = readPackageVersions(pinnedWalk).get(name) ?? [];
      const pinnedRequests = groupRequestsByPackage(pinnedWalk).get(name) ?? [];
      const refused = pinnedRequests.filter((request) => !pinAppliesToRequest(request, pin));
      if (refused.length === 0 && pinnedVersions.join() !== pin) {
        failWith(
          [
            `with versions: { ${JSON.stringify(name)}: ${JSON.stringify(pin)} }, as the report suggests, every request allows the pin, and the bundle holds ${pinnedVersions.join(" and ")} of ${name}`,
          ],
          { scenario: pinned, faults: run.faults },
          build,
          rebuilt,
        );
      }
      const saysSo = readDuplicateReports(rebuilt.warnings).some((again) => again.name === name);
      if (pinnedVersions.length > 1 && !saysSo) {
        failWith(
          [
            `with versions: { ${JSON.stringify(name)}: ${JSON.stringify(pin)} }, the bundle still holds ${pinnedVersions.join(" and ")} of ${name}, and no report says so`,
          ],
          { scenario: pinned, faults: run.faults },
          build,
          rebuilt,
        );
      }
    }
    failWith(problems, run, build);
  },
);

// The other two reports of the README's `duplicates` section.
//
// - Two modes: the build requests one version of a package as a CDN build and also as
//   published files. This report is for every package.
// - Two builds: the bundle holds one file of one version of a shared package from two CDN
//   builds, as esm.sh's build files under `es2022` and under `node`.
//
// The build reports each of them exactly when the walk finds it. And a package whose state the
// bundle holds more than once is named by one of the three reports, when it is a shared package.
property(
  "one version in two modes or from two builds is reported",
  {
    // Two builds of one file need esm.sh and a package with build settings of its own. Few
    // generated scenarios have both, so every second scenario gets them: the package of the
    // first import is built for Node, as in the README's example with `react-dom`.
    prepare: (raw): RawScenario => {
      const [firstImport] = raw.imports;
      if (!firstImport || raw.imports.length % 2 === 0) return { ...raw, duplicates: "warn" };
      const forNode: RawScenario["packages"][number] = {
        key: "name",
        target: firstImport.target,
        cdn: undefined,
        mode: undefined,
        build: { target: "node", conditions: undefined, deps: [] },
      };
      return {
        ...raw,
        duplicates: "warn",
        cdn: "esm",
        platform: "browser",
        packages: [...raw.packages, forNode],
      };
    },
  },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    const walk = walkOf(run, scenario, build);
    const shared = findSharedPackages(scenario, walk);
    const reports = readDuplicateReports(build.warnings);

    // A file that a build names by path of another package counts as a CDN build of its package.
    const modes = new Map<string, Set<string>>();
    for (const request of walk.requests) {
      const key = `${request.version.name}@${request.version.actual}`;
      modes.set(key, (modes.get(key) ?? new Set()).add(request.plan.mode));
    }
    const inTwoModes = new Set(
      [...modes]
        .filter(([, found]) => found.size > 1)
        .map(([key]) => key.slice(0, key.lastIndexOf("@"))),
    );

    const builds = new Map<string, Set<string>>();
    for (const module of walk.modules.values()) {
      const parsed = parseModuleId(module.id);
      // An esm.sh package URL only re-exports a build file, and jsDelivr has one build for each file.
      if (module.served !== "build" || module.label === undefined || parsed?.cdn === "jsdelivr")
        continue;
      // The plugin does not report one package that comes from two CDNs.
      const key = `${parsed?.cdn ?? ""} ${module.name}@${module.version}${parsed?.path ?? ""}`;
      builds.set(key, (builds.get(key) ?? new Set()).add(module.id));
    }
    const fromTwoBuilds = new Set(
      [...builds]
        .filter(([, found]) => found.size > 1)
        .map(([key]) => key.slice(key.indexOf(" ") + 1, key.lastIndexOf("@")))
        .filter((name) => shared.has(name)),
    );

    const problems: string[] = [];
    const compare = (kind: "modes" | "builds", expected: Set<string>, words: string) => {
      const reported = new Set(
        reports.filter((report) => report.kind === kind).map(({ name }) => name),
      );
      for (const name of expected) {
        if (!reported.has(name))
          problems.push(`the bundle holds ${name} ${words}, and no report says so`);
      }
      for (const name of reported) {
        if (!expected.has(name))
          problems.push(`a report says that the bundle holds ${name} ${words}, and it does not`);
      }
    };
    compare("modes", inTwoModes, "as a CDN build and as published files");
    compare("builds", fromTwoBuilds, "from two CDN builds");

    const holders = new Map<string, string[]>();
    for (const module of walk.modules.values()) {
      if (module.holdsState)
        holders.set(module.name, [...(holders.get(module.name) ?? []), module.id]);
    }
    for (const [name, ids] of holders) {
      if (ids.length < 2 || !shared.has(name) || reports.some((report) => report.name === name))
        continue;
      if (new Set(ids.map((id) => parseModuleId(id)?.cdn)).size > 1) continue;
      problems.push(
        `the bundle holds the state of the shared package ${name} in ${ids.join(" and ")}, and no report names it`,
      );
    }
    failWith(problems, run, build);
  },
);

function reportKeys(build: ScenarioBuild, messages: ReadonlyArray<{ text: string }>): Set<string> {
  // A pin that does not apply is the report of two versions, with its cause.
  return new Set(
    readDuplicateReports(messages).map(
      ({ kind, name }) => `${kind === "pin" ? "versions" : kind} of ${name}`,
    ),
  );
}

// Property 5. `duplicates: "error"` fails the build exactly when `"warn"` reports a duplicate,
// and `"ignore"` reports none. The three builds are compared only when the README's rules give
// the scenario one result in every order of requests.
property(
  'duplicates: "error" fails exactly when "warn" warns, and "ignore" never warns',
  {},
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = (duplicates: "warn" | "error" | "ignore") => {
      const changed = { ...scenario, options: { ...scenario.options, duplicates } };
      return buildScenario(changed, directory, cdn, createPluginOptions(changed));
    };
    const warned = await build("warn");
    const walk = walkOf(run, scenario, warned);
    const sameInEveryOrder =
      findOrderIndependentOutcomes(scenario, walk) !== undefined &&
      !hasOrderDependentCommonJsView(scenario, walk);
    const warnedReports = reportKeys(warned, warned.warnings);
    const problems: string[] = [];

    const failed = await build("error");
    const errors = reportKeys(failed, failed.errors);
    if (failed.errors.some(({ text }) => readDuplicateReports([{ text }]).length === 0)) {
      problems.push('duplicates: "error" fails with an error that is no duplicates report');
    }
    if (reportKeys(failed, failed.warnings).size > 0) {
      problems.push('duplicates: "error" reports a duplicate as a warning');
    }
    if (sameInEveryOrder) {
      if (failed.ok !== (warnedReports.size === 0)) {
        problems.push(
          `duplicates: "warn" reports ${warnedReports.size} duplicates (${[...warnedReports].join(", ")}), and duplicates: "error" ${failed.ok ? "succeeds" : "fails"}`,
        );
      }
      for (const key of errors) {
        if (!warnedReports.has(key))
          problems.push(`duplicates: "error" reports ${key}, and "warn" does not`);
      }
    }

    const ignored = await build("ignore");
    if (!ignored.ok) problems.push('duplicates: "ignore" fails');
    const ignoredReports = [...reportKeys(ignored, ignored.warnings)];
    if (ignoredReports.length > 0) {
      problems.push(`duplicates: "ignore" reports ${ignoredReports.join(", ")}`);
    }
    if (
      sameInEveryOrder &&
      readCdnModuleIds(ignored.metafile).join("\n") !== readCdnModuleIds(warned.metafile).join("\n")
    ) {
      problems.push('duplicates: "ignore" gives other module IDs than "warn"');
    }
    failWith(problems, run, warned, failed, ignored);
  },
);

// Property 6. A pin wins for an import in a file of the user: over the version in the import,
// over the range of the project's `package.json`, and over `latest`. Only a version that the
// `resolvePackage` hook returns wins over a pin.
property(
  "a pin wins for imports in user files",
  {
    // The first pin is for the package of the first import.
    prepare: (raw) => {
      const [firstImport] = raw.imports;
      const [firstPin, ...otherPins] = raw.versions;
      const target = firstImport?.target ?? 0;
      const pin = firstPin ?? { target, base: 0, style: "exact" as const, range: "caret" as const };
      return { ...raw, duplicates: "warn", versions: [{ ...pin, target }, ...otherPins] };
    },
  },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    if (!build.ok || !build.metafile) {
      failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
      return;
    }
    const problems: string[] = [];
    let pinnedImports = 0;
    for (const userImport of scenario.imports) {
      const pin = scenario.options.versions[userImport.name];
      const { hook } = scenario;
      if (pin === undefined || (hook?.kind === "version" && hook.package === userImport.name))
        continue;
      pinnedImports += 1;
      const kind = {
        import: "import-statement",
        require: "require-call",
        dynamic: "dynamic-import",
      }[userImport.kind];
      const found = build.metafile.inputs[userImport.file]?.imports.find(
        (candidate) => candidate.original === userImport.specifier && candidate.kind === kind,
      );
      // A require() of a shared package gets the CommonJS view of the build; the view's path is the build URL.
      const moduleId = found?.path.replace(/^cdn-imports(?:-commonjs-view)?:/u, "") ?? "";
      const parsed = parseModuleId(moduleId);
      if (!parsed || parsed.name !== userImport.name) {
        problems.push(
          `${userImport.file} imports ${userImport.specifier} and gets ${found?.path ?? "nothing"}`,
        );
        continue;
      }
      const { version } = parsed;
      let wins: boolean;
      if (isExactVersion(pin)) wins = version === pin;
      else if (pin === "latest" || pin === "next") {
        wins = version === resolveRegistryVersion(scenario.registry, userImport.name, pin);
      } else wins = isExactVersion(version) && versionSatisfies(version, pin);
      if (!wins) {
        problems.push(
          `${userImport.file} imports ${userImport.specifier} and gets ${userImport.name}@${version}, and "versions" pins ${userImport.name} to ${pin}`,
        );
      }
    }
    if (pinnedImports === 0 && scenario.hook?.kind !== "version") {
      problems.push(
        "the scenario has no import of a pinned package, so the property tested nothing",
      );
    }
    failWith(problems, run, build);
  },
);
