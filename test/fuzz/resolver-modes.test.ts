import type { PackageMode } from "../../src/index";
import { createPropertyRunner, failWith } from "./resolver-harness";
import { COMMONJS_VIEW_NAMESPACE, parseModuleId, walkBuild } from "./resolver-oracle";
import type { ResolverScenario } from "./resolver-scenario";
import { buildScenario } from "./resolver-scenario";
import type { SyntheticCdnName } from "./synthetic-cdn";

const property = createPropertyRunner();

type Served = "CDN build" | "published files";
type AutoMode = (scenario: Pick<ResolverScenario, "platform" | "conditions">) => Served;

// The table of the README's `mode` section, one row for each CDN. A Node build is a build with
// `platform: "node"`. jsDelivr also uses published files for the `neutral` platform and for
// esbuild `conditions`.
const MODE_TABLE: Record<
  SyntheticCdnName,
  Record<Exclude<PackageMode, "auto">, Served> & { auto: AutoMode }
> = {
  esm: {
    auto: ({ platform }) => (platform === "node" ? "published files" : "CDN build"),
    "cdn-build": "CDN build",
    published: "published files",
  },
  jsdelivr: {
    auto: ({ platform, conditions }) =>
      platform === "browser" && !conditions?.length ? "CDN build" : "published files",
    "cdn-build": "CDN build",
    published: "published files",
  },
  unpkg: {
    auto: () => "published files",
    "cdn-build": "CDN build",
    published: "published files",
  },
};

// The shape of a module ID for each cell of the table: where the README says "CDN build
// (`/+esm`)", "Published files, requested with `?raw`", and "CDN build from esm.unpkg.com".
const MODULE_ID_SHAPE: Record<SyntheticCdnName, Record<Served, RegExp>> = {
  esm: {
    "CDN build": /^https:\/\/esm\.sh\/[^?]+\?(?!.*\braw\b).*\btarget=/u,
    "published files": /^https:\/\/esm\.sh\/[^?]+\?raw=true$/u,
  },
  jsdelivr: {
    "CDN build": /^https:\/\/cdn\.jsdelivr\.net\/npm\/.+\/\+esm$/u,
    "published files": /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?!.*\/\+esm$).+\.[cm]?js$/u,
  },
  unpkg: {
    "CDN build": /^https:\/\/esm\.unpkg\.com\//u,
    "published files": /^https:\/\/unpkg\.com\/.+\.[cm]?js$/u,
  },
};

// Property 9. For a random `cdn`, `mode`, `platform`, `conditions`, and import kind, every
// package request gets a module ID of the shape that the README's table says. The scenario has
// no `packages` entry and no hook, so the global options decide.
property(
  "the module ID of a package request has the shape that the mode table says",
  { prepare: (raw) => ({ ...raw, packages: [], hook: undefined, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const build = await buildScenario(scenario, directory, cdn);
    if (!build.ok || !build.metafile) {
      failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
      return;
    }
    const walk = walkBuild(scenario, build.metafile);
    const row = MODE_TABLE[scenario.options.cdn];
    const cell = row[scenario.options.mode];
    const byMode = typeof cell === "function" ? cell(scenario) : cell;
    const problems: string[] = [];
    for (const request of walk.requests) {
      // A file that a build names by path is no package request.
      if (request.version.origin === "build-file") continue;
      // A `require()` gets published files, in every mode, unless it gets the CommonJS view
      // of the build that an `import` gets. The walk checks when a view is due.
      const served = request.commonJs && !request.throughCommonJsView ? "published files" : byMode;
      if (!MODULE_ID_SHAPE[scenario.options.cdn][served].test(request.moduleId)) {
        problems.push(
          `${request.version.importer} ${request.commonJs ? "requires" : "imports"} ${request.version.name}${request.subpath} and gets ${request.moduleId}, and the table says ${served}`,
        );
      }
    }
    failWith(problems, run, build);
  },
);

// The second rule of the table, with every option: `packages` entries, the hook, and a build
// that the CDN cannot make. A `require()` gets published files, or the CommonJS view of a CDN
// build. It never gets a CDN build itself, and only a `require()` gets a view. The walk checks
// which packages may get a view.
property(
  "a require() gets published files or the CommonJS view of a CDN build",
  {
    prepare: (raw) => ({ ...raw, duplicates: "warn" }),
    faults: ({ failedBuild }) => ({ failedBuild }),
  },
  async (run) => {
    const { scenario, faults, directory, cdn } = run;
    cdn.serve(scenario.registry, faults);
    const build = await buildScenario(scenario, directory, cdn);
    const problems: string[] = [];
    for (const [importer, input] of Object.entries(build.metafile?.inputs ?? {})) {
      // The one import of a view is the build itself.
      if (importer.startsWith(`${COMMONJS_VIEW_NAMESPACE}:`)) continue;
      for (const found of input.imports) {
        const throughView = found.path.startsWith(`${COMMONJS_VIEW_NAMESPACE}:`);
        if (found.kind !== "require-call") {
          if (throughView) {
            problems.push(
              `${importer} imports ${found.original ?? "?"} (${found.kind}) and gets the CommonJS view ${found.path}, which only a require() gets`,
            );
          }
          continue;
        }
        if (throughView) {
          const id = found.path.slice(COMMONJS_VIEW_NAMESPACE.length + 1);
          if (parseModuleId(id)?.kind === "build") continue;
          problems.push(
            `${importer} requires ${found.original ?? "?"} and gets a CommonJS view of ${id}, which is no CDN build`,
          );
          continue;
        }
        if (!found.path.startsWith("cdn-imports:")) continue;
        const id = found.path.slice("cdn-imports:".length);
        if (parseModuleId(id)?.kind === "published") continue;
        problems.push(
          `${importer} requires ${found.original ?? "?"} and gets ${id}, which is no published file`,
        );
      }
    }
    failWith(problems, run, build);
  },
);
