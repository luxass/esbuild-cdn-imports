import type { PropertyRun } from "./resolver-harness";
import { createPropertyRunner, describeThrown, failWith } from "./resolver-harness";
import {
  checkBundleResult,
  checkPackageVersions,
  parseModuleId,
  walkBuild,
} from "./resolver-oracle";
import type { BundleResult, ScenarioBuild } from "./resolver-scenario";
import { buildScenario, readCdnModuleIds, runBundle } from "./resolver-scenario";
import { isExactVersion } from "./synthetic-registry";

const property = createPropertyRunner();

async function runBundleOf(run: PropertyRun, build: ScenarioBuild): Promise<BundleResult> {
  try {
    return await runBundle(build.output ?? "");
  } catch (error) {
    failWith([`the bundle throws when it runs: ${describeThrown(error)}`], run, build);
    throw error;
  }
}

// Property 1. With the versions that the README's rules select, the bundle returns what the
// registry says: the sum of the numbers of all modules, the module that each import of the
// user gets, and one instance of each package for each module that holds its state.
property(
  "the bundle computes what the registry says",
  { prepare: (raw) => ({ ...raw, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    if (!build.ok || !build.metafile) {
      failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
      return;
    }
    const walk = walkBuild(scenario, build.metafile);
    failWith(walk.problems, run, build);
    failWith(checkPackageVersions(scenario, walk), run, build);
    failWith(checkBundleResult(walk, await runBundleOf(run, build)), run, build);
  },
);

// Property 2. No module ID holds a tag or a range. The one exception of the README is a tag or
// range for which the CDN gave no exact version; the build then keeps it and reports a warning.
// The CDN model causes that for one package in some scenarios.
property(
  "no module ID holds a tag or a range",
  {
    prepare: (raw) => ({ ...raw, duplicates: "warn" }),
    faults: ({ unreadableManifest }) => ({ unreadableManifest }),
  },
  async (run) => {
    const { scenario, faults, directory, cdn } = run;
    cdn.serve(scenario.registry, faults);
    const build = await buildScenario(scenario, directory, cdn);
    // Without the version of a tag or range, published files can fail to load.
    if (!build.ok && faults.unreadableManifests.size > 0) return;
    if (!build.ok) failWith(["the build failed, and nothing in the scenario is wrong"], run, build);

    const problems: string[] = [];
    for (const id of readCdnModuleIds(build.metafile)) {
      const parsed = parseModuleId(id);
      if (!parsed) {
        problems.push(`the module ID ${id} is no URL of a package on a CDN`);
        continue;
      }
      if (isExactVersion(parsed.version)) continue;
      if (!faults.unreadableManifests.has(parsed.name)) {
        problems.push(
          `the module ID ${id} names ${parsed.name}@${parsed.version}, and the CDN gave an exact version for it`,
        );
        continue;
      }
      const kept = `${parsed.name}@${parsed.version}`;
      const warned = build.warnings.some(
        ({ text }) =>
          text.startsWith(`Could not read the exact version of ${kept} `) ||
          text.startsWith(`Could not read package.json of ${kept} `),
      );
      if (!warned) problems.push(`the module ID ${id} keeps ${kept}, and no warning says so`);
    }
    failWith(problems, run, build);
  },
);

// Property 3. One package has one plan. For one package, subpath, and version, every import
// gets the same module ID, whoever imports it. An `import` and a `require()` can differ,
// because a `require()` gets published files unless the package is shared. A `require()` that
// gets the CommonJS view of a build counts as an `import`: the view must wrap the build that an
// `import` gets. A file that a CDN build names by path is no package request.
property(
  "one package and subpath has one module ID for every importer",
  { prepare: (raw) => ({ ...raw, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    if (!build.ok || !build.metafile) {
      failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
      return;
    }
    const walk = walkBuild(scenario, build.metafile);
    failWith(walk.problems, run, build);

    const moduleIds = new Map<string, Map<string, string>>();
    for (const request of walk.requests) {
      if (request.version.origin === "build-file") continue;
      const { name, actual, importer } = request.version;
      // A require() through the CommonJS view must name the build that an import gets.
      const kind = request.commonJs && !request.throughCommonJsView ? "require()" : "import";
      const key = `${name}${request.subpath}@${actual} by ${kind}`;
      const found = moduleIds.get(key) ?? new Map<string, string>();
      found.set(request.moduleId, importer);
      moduleIds.set(key, found);
    }
    const problems = [...moduleIds]
      .filter(([, found]) => found.size > 1)
      .map(
        ([key, found]) =>
          `${key} has ${found.size} module IDs: ${[...found].map(([id, importer]) => `${id} for ${importer}`).join(", ")}`,
      );
    failWith(problems, run, build);
  },
);
