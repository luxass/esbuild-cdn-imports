import { createPropertyRunner, describeThrown, failWith } from "./resolver-harness";
import {
  checkBundleResult,
  checkPackageVersions,
  parseModuleId,
  planRequest,
  walkBuild,
} from "./resolver-oracle";
import { buildScenario, runBundle } from "./resolver-scenario";
import { noCdnFaults } from "./synthetic-cdn";
import { findPackage } from "./synthetic-registry";

const property = createPropertyRunner();

// The README's section "When a CDN build fails". The CDNs cannot build any version of the
// package of the first import. jsDelivr answers with its module that throws or with status
// 404, and the other CDNs with status 404; status 500 is rare, because the plugin tries it
// three times.
//
// - In `auto` mode the build succeeds: the published files of the package are in the bundle
//   under the module ID of the build, with one warning for each replaced module, and the
//   bundle returns what the registry says.
// - With `mode: "cdn-build"` the failure stays: jsDelivr's module that throws is in the bundle
//   with a warning, and any other failed build is a load error. A build file that another
//   build names by path gets no replacement either.
property(
  "published files replace a CDN build that fails in auto mode",
  {
    // The first import is an `import`, which can get a CDN build.
    prepare: (raw) => {
      const [firstImport, ...otherImports] = raw.imports;
      const imports = firstImport
        ? [{ ...firstImport, kind: "import" as const }, ...otherImports]
        : [];
      return { ...raw, duplicates: "warn", imports };
    },
    faults: (raw, scenario) => {
      const faults = noCdnFaults();
      const [firstImport] = scenario.imports;
      const found = findPackage(scenario.registry, firstImport?.name ?? "");
      const kind =
        raw.failedBuild?.kind ?? (scenario.imports.length % 2 === 0 ? "stub" : "not-found");
      for (const { name, version } of found?.versions ?? []) {
        faults.failedBuilds.set(`${name}@${version}`, kind);
      }
      return faults;
    },
  },
  async (run) => {
    const { scenario, faults, directory, cdn } = run;
    cdn.serve(scenario.registry, faults);
    const build = await buildScenario(scenario, directory, cdn);
    const problems: string[] = [];

    if (!build.ok || !build.metafile) {
      // Each error must be the failed build of a request that gets no replacement.
      for (const { text } of build.errors) {
        const [url = ""] = /https:\/\/\S+/u.exec(text) ?? [];
        const parsed = parseModuleId(url.replace(/[:.,]+$/u, ""));
        const { hook } = scenario;
        const hookMode =
          hook?.kind === "mode" && hook.package === parsed?.name ? hook.mode : undefined;
        const keepsFailure =
          parsed !== undefined &&
          faults.failedBuilds.has(`${parsed.name}@${parsed.version}`) &&
          (parsed.kind === "build-file" ||
            !planRequest(scenario, parsed.name, false, hookMode).chosenByAuto);
        if (!keepsFailure)
          problems.push(
            `the build fails with an error that published files should prevent: ${text}`,
          );
      }
      failWith(problems, run, build);
      return;
    }

    const walk = walkBuild(scenario, build.metafile, faults);
    failWith(walk.problems, run, build);
    failWith(checkPackageVersions(scenario, walk), run, build);

    const replaced = new Set(
      walk.requests
        .filter((request) => request.replacedByPublishedFiles)
        .map(({ moduleId }) => moduleId),
    );
    const replacements = build.warnings.filter(({ text }) =>
      text.startsWith("Published files replaced a CDN build that failed. "),
    );
    for (const id of replaced) {
      const named = replacements.filter(({ text }) => text.includes(` could not build ${id}`));
      if (named.length !== 1)
        problems.push(`${named.length} warnings say that published files replaced ${id}`);
    }
    if (replacements.length !== replaced.size) {
      problems.push(
        `${replacements.length} warnings say that published files replaced a build, and the bundle holds ${replaced.size} such modules`,
      );
    }
    for (const id of walk.failedBuildStubs) {
      const warned = build.warnings.some(({ text }) =>
        text.includes(`could not build ${id} as an ES module`),
      );
      if (!warned)
        problems.push(
          `the bundle holds jsDelivr's module that throws for ${id}, and no warning says so`,
        );
    }

    let thrown: unknown;
    try {
      const result = await runBundle(build.output ?? "");
      if (walk.failedBuildStubs.length === 0) problems.push(...checkBundleResult(walk, result));
    } catch (error) {
      thrown = error;
    }
    if (walk.failedBuildStubs.length > 0 && !describeThrown(thrown).includes("Failed to bundle")) {
      problems.push(
        `the bundle holds jsDelivr's module that throws, and running it gives: ${describeThrown(thrown)}`,
      );
    }
    if (walk.failedBuildStubs.length === 0 && thrown !== undefined) {
      problems.push(`the bundle throws when it runs: ${describeThrown(thrown)}`);
    }
    failWith(problems, run, build);
  },
);
