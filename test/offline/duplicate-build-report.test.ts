import { Buffer } from "node:buffer";

import type { BuildFailure, BuildOptions, Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

import type { CdnBuildFileVariant, CdnProvider } from "../../src/cdn-provider";
import { esmShProvider } from "../../src/esm-sh/esm-sh-provider";
import type { CdnBuildOptions, Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { jsdelivrProvider } from "../../src/jsdelivr/jsdelivr-provider";
import { unpkgProvider } from "../../src/unpkg/unpkg-provider";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { cdnModuleIds } from "./synthetic-cdn-packages";

// The third report of a package that the bundle contains twice: one file of one `name@version`
// from two CDN builds. On esm.sh a build names the files of its dependencies by path, with its
// own build settings. So `packages: { renderer: { build: { target: "node" } } }` brings
// /core@19.1.0/node/core.mjs beside the app's /core@19.1.0/es2022/core.mjs: one version, one
// mode, and two copies.
const serve = useCdnHttp();

type Route = ReturnType<typeof cdnBody>;

const esm = "https://esm.sh";

/** The `X-` segment that esm.sh writes into a build path for these settings, one line each. */
function settingsSegment(...lines: string[]): string {
  return `X-${Buffer.from(lines.join("\n")).toString("base64url")}/`;
}

/** The URL of a package request on esm.sh as the plugin writes it for these build settings. */
function packageUrl(id: string, build: CdnBuildOptions = {}): string {
  return esmShProvider.buildPackageUrl(id, build).href;
}

const coreBody = "export const state = { renders: 0 };";

/** The package URL of `core@19.1.0` and the build file that it re-exports, under `variant`, such as `es2022/`. */
function coreBuild(build: CdnBuildOptions, variant: string, file = "core.mjs"): Route[] {
  const path = `/core@19.1.0/${variant}${file}`;
  return [
    cdnBody(packageUrl("core@19.1.0", build), `export * from "${path}";`),
    cdnBody(esm + path, coreBody),
  ];
}

/**
 * The package URL of `renderer@19.1.0` and its build file, which names the file of the core by
 * path under the same `variant`, as esm.sh's build of `react-dom` names React.
 */
function rendererBuild(build: CdnBuildOptions, variant: string, coreFile = "core.mjs"): Route[] {
  const path = `/renderer@19.1.0/${variant}renderer.mjs`;
  const corePath = `/core@19.1.0/${variant}${coreFile}`;
  return [
    cdnBody(packageUrl("renderer@19.1.0", build), `export * from "${path}";`),
    cdnBody(esm + path, `export { state as rendererState } from "${corePath}";`),
  ];
}

function coreFileOfRenderer(variant: string, file = "core.mjs"): Route {
  return cdnBody(`${esm}/core@19.1.0/${variant}${file}`, coreBody);
}

const source = `
  import { state } from "core";
  import { rendererState } from "renderer";
  export const actual = state === rendererState;
`;
const versions = { core: "19.1.0", renderer: "19.1.0" };

function twoBuildsText(parts: {
  name?: string;
  version?: string;
  first: string;
  second: string;
  entry: string;
}): string {
  const { name = "core", version = "19.1.0", first, second, entry } = parts;
  return `Two builds of one package are in the bundle: ${name}@${version} ${first}, and ${second}. A package that keeps state, as React does for hooks, fails when it is loaded twice. A CDN build names the files of its dependencies itself, with its own build settings. To request one build everywhere, set packages: { "${name}": { build: ${entry} } } in the plugin options. If you need both builds, set duplicates: "ignore" to turn this report off.`;
}

async function buildFailureOf(
  code: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(code, plugin, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function warningsOf(result: { warnings: { text: string }[] }): string[] {
  return result.warnings.map(({ text }) => text);
}

describe("one package with other build settings than the package that imports it, on esm.sh", () => {
  const settings: Array<{
    name: string;
    build: CdnBuildOptions;
    /** The segments that the build settings add to a build path, up to the file. */
    variant: string;
    /** The file of the core in that build. */
    coreFile?: string;
    words: string;
    entry: string;
  }> = [
    {
      name: "a target",
      build: { target: "node" },
      variant: "node/",
      words: "built for node",
      entry: '{ target: "node" }',
    },
    {
      name: "conditions",
      build: { conditions: ["worker"] },
      variant: `${settingsSegment("cworker")}es2022/`,
      words: "built for es2022 with conditions worker",
      entry: '{ conditions: ["worker"] }',
    },
    {
      name: "deps",
      build: { deps: ["peer@1.0.0"] },
      variant: `${settingsSegment("dpeer@1.0.0")}es2022/`,
      words: "built for es2022 with deps peer@1.0.0",
      entry: '{ deps: ["peer@1.0.0"] }',
    },
    {
      name: "a target, conditions, and deps together",
      build: { target: "node", conditions: ["react-server", "worker"], deps: ["peer@1.0.0"] },
      variant: `${settingsSegment("dpeer@1.0.0", "creact-server,worker")}node/`,
      words: "built for node with conditions react-server, worker and deps peer@1.0.0",
      entry: '{ target: "node", conditions: ["react-server", "worker"], deps: ["peer@1.0.0"] }',
    },
    {
      name: "external and alias",
      build: { external: ["peer"], alias: { helper: "other/helper" } },
      variant: `${settingsSegment("epeer", "ahelper:other/helper")}es2022/`,
      words: "built for es2022 with external peer and alias helper:other/helper",
      entry: '{ alias: { "helper": "other/helper" }, external: ["peer"] }',
    },
    {
      name: "a development build",
      build: { dev: true },
      variant: "es2022/",
      coreFile: "core.development.mjs",
      words: "built as a development build for es2022",
      entry: "{ dev: true }",
    },
  ];

  describe.each(settings)("with $name", ({ build, variant, coreFile, words, entry }) => {
    const options: Options = { cdn: "esm", versions, packages: { renderer: { build } } };

    it("reports the two builds in words, who imports each, and the packages entry", async () => {
      serve([
        ...coreBuild({}, "es2022/"),
        ...rendererBuild(build, variant, coreFile),
        coreFileOfRenderer(variant, coreFile),
      ]);
      const result = await buildCdnCaseWithWarnings(source, options);
      // Two copies of the core: the state of one is not the state of the other.
      expect(valueOf(result)).toBe(false);
      expect(warningsOf(result)).toEqual([
        twoBuildsText({
          first: "built for es2022, which <stdin> imports",
          second: `${words}, which renderer@19.1.0 imports`,
          entry,
        }),
      ]);
    });

    it("has one build with the packages entry that the report names", async () => {
      serve([...coreBuild(build, variant, coreFile), ...rendererBuild(build, variant, coreFile)]);
      const result = await buildCdnCase(source, {
        ...options,
        packages: { renderer: { build }, core: { build } },
      });
      expect(valueOf(result)).toBe(true);
    });
  });

  it("names the default build when the app set the other one for the shared package only", async () => {
    // The renderer's build names the core for es2022, and nothing can change that path. So
    // the entry is the one that takes the app's own setting back.
    serve([
      ...coreBuild({ target: "node" }, "node/"),
      ...rendererBuild({}, "es2022/"),
      coreFileOfRenderer("es2022/"),
    ]);
    const result = await buildCdnCaseWithWarnings(source, {
      cdn: "esm",
      versions,
      packages: { core: { build: { target: "node" } } },
    });
    expect(warningsOf(result)).toEqual([
      twoBuildsText({
        first: "built for node, which <stdin> imports",
        second: "built for es2022, which renderer@19.1.0 imports",
        entry: '{ target: "es2022" }',
      }),
    ]);
  });

  it("turns a setting off in the entry when the build to request does not have it", async () => {
    // The global conditions reach the app's core. The renderer has none.
    serve([
      ...coreBuild({ conditions: ["worker"] }, `${settingsSegment("cworker")}es2022/`),
      ...rendererBuild({}, "es2022/"),
      coreFileOfRenderer("es2022/"),
    ]);
    const result = await buildCdnCaseWithWarnings(source, {
      cdn: "esm",
      versions,
      build: { conditions: ["worker"] },
      packages: { renderer: { build: { conditions: [] } } },
    });
    expect(warningsOf(result)).toEqual([
      twoBuildsText({
        first: "built for es2022 with conditions worker, which <stdin> imports",
        second: "built for es2022, which renderer@19.1.0 imports",
        entry: "{ conditions: [] }",
      }),
    ]);
  });

  it("names the build that is not the default when two libraries bring the two builds", async () => {
    // The app does not import the core, so the plugin cannot know which build it wants. The
    // pin makes the core a shared package.
    const library = (name: string, variant: string, build: CdnBuildOptions) => [
      cdnBody(
        packageUrl(`${name}@1.0.0`, build),
        `export { state as ${name} } from "/core@19.1.0/${variant}core.mjs";`,
      ),
      coreFileOfRenderer(variant),
    ];
    serve([...library("first", "es2022/", {}), ...library("second", "node/", { target: "node" })]);
    const result = await buildCdnCaseWithWarnings(
      `
        import { first } from "first@1.0.0";
        import { second } from "second@1.0.0";
        export const actual = first === second;
      `,
      {
        cdn: "esm",
        versions: { core: "19.1.0" },
        packages: { second: { build: { target: "node" } } },
      },
    );
    expect(valueOf(result)).toBe(false);
    expect(warningsOf(result)).toEqual([
      twoBuildsText({
        first: "built for es2022, which first@1.0.0 imports",
        second: "built for node, which second@1.0.0 imports",
        entry: '{ target: "node" }',
      }),
    ]);
  });

  it("names who asked for the package when the two builds share a file that their entries import", async () => {
    // The entries differ, and each imports ./shared.mjs of its own build.
    const shared = (variant: string) =>
      cdnBody(`${esm}/core@19.1.0/${variant}shared.mjs`, coreBody);
    serve([
      cdnBody(packageUrl("core@19.1.0/app"), 'export * from "/core@19.1.0/es2022/app.mjs";'),
      cdnBody(`${esm}/core@19.1.0/es2022/app.mjs`, 'export { state } from "./shared.mjs";'),
      shared("es2022/"),
      ...rendererBuild({ target: "node" }, "node/", "server.mjs"),
      cdnBody(`${esm}/core@19.1.0/node/server.mjs`, 'export { state } from "./shared.mjs";'),
      shared("node/"),
    ]);
    const result = await buildCdnCaseWithWarnings(
      `
        import { state } from "core/app";
        import { rendererState } from "renderer";
        export const actual = state === rendererState;
      `,
      { cdn: "esm", versions, packages: { renderer: { build: { target: "node" } } } },
    );
    expect(valueOf(result)).toBe(false);
    expect(warningsOf(result)).toEqual([
      twoBuildsText({
        first: "built for es2022, which <stdin> imports",
        second: "built for node, which renderer@19.1.0 imports",
        entry: '{ target: "node" }',
      }),
    ]);
  });

  it("reports a package one time, also when a third build of it comes", async () => {
    serve([
      ...coreBuild({}, "es2022/"),
      ...rendererBuild({ target: "node" }, "node/"),
      coreFileOfRenderer("node/"),
      cdnBody(
        packageUrl("third@1.0.0", { target: "deno" }),
        'import "/core@19.1.0/deno/core.mjs";',
      ),
      coreFileOfRenderer("deno/"),
    ]);
    const result = await buildCdnCaseWithWarnings(`${source} import "third@1.0.0";`, {
      cdn: "esm",
      versions,
      packages: {
        renderer: { build: { target: "node" } },
        third: { build: { target: "deno" } },
      },
    });
    expect(warningsOf(result)).toHaveLength(1);
  });
});

describe("the duplicates option and the report of two builds", () => {
  const options: Options = {
    cdn: "esm",
    versions,
    packages: { renderer: { build: { target: "node" } } },
  };
  const report = twoBuildsText({
    first: "built for es2022, which <stdin> imports",
    second: "built for node, which renderer@19.1.0 imports",
    entry: '{ target: "node" }',
  });
  // The build file of the renderer answers only after the app's build of the core was
  // requested, so the build of the core that the renderer names is the second one.
  const routes = (): Route[] => {
    let release = () => {};
    const appCoreRequested = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inOrder = (route: Route): Route => {
      if (route.url === `${esm}/core@19.1.0/es2022/core.mjs`) {
        return {
          ...route,
          response: () => {
            release();
            return route.response();
          },
        };
      }
      if (route.url !== `${esm}/renderer@19.1.0/node/renderer.mjs`) return route;
      const afterAppCore = async () => {
        await appCoreRequested;
        return route.response();
      };
      // The mock server awaits a response that is a promise.
      return { ...route, response: afterAppCore as unknown as Route["response"] };
    };
    return [...coreBuild({}, "es2022/"), ...rendererBuild({ target: "node" }, "node/")].map(
      inOrder,
    );
  };

  it('is a warning with duplicates: "warn"', async () => {
    serve([...routes(), coreFileOfRenderer("node/")]);
    const result = await buildCdnCaseWithWarnings(source, { ...options, duplicates: "warn" });
    expect(warningsOf(result)).toEqual([report]);
    // The warning is at the import that brings the second build.
    expect(result.warnings[0]?.location?.file).toBe(
      `cdn-imports:${esm}/renderer@19.1.0/node/renderer.mjs`,
    );
  });

  it('is a build error with duplicates: "error", and the second build is not requested', async () => {
    serve(routes());
    const failure = await buildFailureOf(source, { ...options, duplicates: "error" });
    expect(failure.errors.map(({ text }) => text)).toEqual([report]);
    expect(warningsOf(failure)).toEqual([]);
  });

  it('is silent with duplicates: "ignore", and the bundle still has both builds', async () => {
    serve([...routes(), coreFileOfRenderer("node/")]);
    const result = await buildCdnCase(source, { ...options, duplicates: "ignore" });
    expect(valueOf(result)).toBe(false);
    expect(cdnModuleIds(result)).toEqual(
      expect.arrayContaining([
        `${esm}/core@19.1.0/es2022/core.mjs`,
        `${esm}/core@19.1.0/node/core.mjs`,
      ]),
    );
  });
});

describe("what is no second build", () => {
  it("two different files of one package in one build", async () => {
    serve([
      cdnBody(
        packageUrl("core@19.1.0"),
        'export * from "/core@19.1.0/es2022/core.mjs"; import "/core@19.1.0/es2022/extra.mjs";',
      ),
      cdnBody(`${esm}/core@19.1.0/es2022/core.mjs`, 'export * from "./chunk.mjs";'),
      cdnBody(`${esm}/core@19.1.0/es2022/chunk.mjs`, coreBody),
      cdnBody(`${esm}/core@19.1.0/es2022/extra.mjs`, 'import "./chunk.mjs";'),
    ]);
    const result = await buildCdnCase('export { state as actual } from "core";', {
      cdn: "esm",
      versions,
    });
    expect(valueOf(result)).toEqual({ renders: 0 });
  });

  it("two package URLs with two targets that re-export one build file: a package URL holds no state", async () => {
    // The user writes the URL of the node target. Its answer re-exports the es2022 file.
    const nodeUrl = `${esm}/core@19.1.0?target=node`;
    serve([
      ...coreBuild({}, "es2022/"),
      cdnBody(nodeUrl, 'export * from "/core@19.1.0/es2022/core.mjs";'),
    ]);
    const result = await buildCdnCase(
      `
        import { state } from "core";
        import { state as other } from "${nodeUrl}";
        export const actual = state === other;
      `,
      { cdn: "esm", versions },
    );
    expect(valueOf(result)).toBe(true);
  });

  it("two builds of a package that is not shared", async () => {
    // No file of the user imports the core, and nothing pins it.
    serve([
      cdnBody(packageUrl("first@1.0.0"), 'import "/core@19.1.0/es2022/core.mjs";'),
      coreFileOfRenderer("es2022/"),
      cdnBody(
        packageUrl("second@1.0.0", { target: "node" }),
        'import "/core@19.1.0/node/core.mjs";',
      ),
      coreFileOfRenderer("node/"),
    ]);
    await buildCdnCase('import "first@1.0.0"; import "second@1.0.0";', {
      cdn: "esm",
      packages: { second: { build: { target: "node" } } },
    });
  });

  it("two versions of a package in two builds: that is the report of two versions", async () => {
    serve([
      ...coreBuild({}, "es2022/"),
      ...rendererBuild({ target: "node" }, "node/").map((route) =>
        route.url.endsWith("renderer.mjs")
          ? cdnBody(
              route.url,
              'export { state as rendererState } from "/core@19.0.0/node/core.mjs";',
            )
          : route,
      ),
      cdnBody(`${esm}/core@19.0.0/node/core.mjs`, coreBody),
    ]);
    const result = await buildCdnCaseWithWarnings(source, {
      cdn: "esm",
      versions,
      packages: { renderer: { build: { target: "node" } } },
    });
    expect(warningsOf(result)).toEqual([
      expect.stringContaining("Two versions of one package are in the bundle: core@19.1.0"),
    ]);
  });
});

describe("a package that becomes shared after the bundle has two builds of it", () => {
  // Two libraries bring the core in two builds. A file of the user is loaded only after the
  // bundle has these builds of the core: the routes of their build files release it.
  function lateUserFile(contents: string, releasedBy = ["es2022/", "node/"]) {
    let release = () => {};
    const bothBuildsInBundle = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitingFor = new Set(
      releasedBy.map((variant) => `${esm}/core@19.1.0/${variant}core.mjs`),
    );
    const plugin: Plugin = {
      name: "late-user-file",
      setup(build) {
        build.onResolve({ filter: /^\.\/late$/ }, () => ({
          path: "late.js",
          namespace: "late-user-file",
        }));
        build.onLoad({ filter: /.*/, namespace: "late-user-file" }, async () => {
          await bothBuildsInBundle;
          return { contents, loader: "js" };
        });
      },
    };
    const releasing = (route: Route): Route =>
      waitingFor.has(route.url)
        ? {
            ...route,
            response: () => {
              waitingFor.delete(route.url);
              if (waitingFor.size === 0) release();
              return route.response();
            },
          }
        : route;
    const routes: Route[] = [
      cdnBody(packageUrl("first@1.0.0"), 'import "/core@19.1.0/es2022/core.mjs";'),
      coreFileOfRenderer("es2022/"),
      cdnBody(
        packageUrl("second@1.0.0", { target: "node" }),
        'import "/core@19.1.0/node/core.mjs";',
      ),
      coreFileOfRenderer("node/"),
      // The late import of the core is a request of its own, for the build that is there.
      cdnBody(packageUrl("core@19.1.0"), 'export * from "/core@19.1.0/es2022/core.mjs";'),
    ].map(releasing);
    return { plugin, routes };
  }
  const lateSource = 'import "first@1.0.0"; import "second@1.0.0"; import "./late";';
  const options: Options = { cdn: "esm", packages: { second: { build: { target: "node" } } } };
  const report = twoBuildsText({
    first: "built for es2022, which first@1.0.0 imports",
    second: "built for node, which second@1.0.0 imports",
    entry: '{ target: "node" }',
  });

  it("is reported at the import that makes the package shared", async () => {
    const { plugin, routes } = lateUserFile('import "core@19.1.0";');
    serve(routes);
    const result = await buildCdnCaseWithWarnings(lateSource, options, {
      plugins: [plugin, CDNImports(options)],
    });
    expect(warningsOf(result)).toEqual([report]);
    expect(result.warnings[0]?.location?.file).toBe("late-user-file:late.js");
  });

  it('fails the build then too with duplicates: "error"', async () => {
    const { plugin, routes } = lateUserFile('import "core@19.1.0";');
    // The build stops at the late import, so the core is not requested for it.
    serve(routes.filter((route) => route.url !== packageUrl("core@19.1.0")));
    const failure = await buildFailureOf(lateSource, options, {
      plugins: [plugin, CDNImports({ ...options, duplicates: "error" })],
    });
    expect(failure.errors.map(({ text }) => text)).toEqual([report]);
  });

  it("is reported in the other order too, when the package is shared before the second build comes", async () => {
    // The pin makes the core shared from the start. The late file imports the second library,
    // after the build file of the first library is in the bundle.
    const { plugin, routes } = lateUserFile('import "second@1.0.0";', ["es2022/"]);
    serve(routes.filter((route) => route.url !== packageUrl("core@19.1.0")));
    const pinned = { ...options, versions: { core: "19.1.0" } };
    const result = await buildCdnCaseWithWarnings(
      'import "first@1.0.0"; import "./late";',
      pinned,
      {
        plugins: [plugin, CDNImports(pinned)],
      },
    );
    expect(warningsOf(result)).toEqual([report]);
    expect(result.warnings[0]?.location?.file).toBe(
      `cdn-imports:${packageUrl("second@1.0.0", { target: "node" })}`,
    );
  });
});

describe("two builds on esm.unpkg.com, where the query of a module URL is the build", () => {
  const unpkgEsm = "https://esm.unpkg.com";
  // The `resolvePackage` hook gives the library's request other build settings.
  const options: Options = {
    cdn: "unpkg",
    mode: "cdn-build",
    resolvePackage: (request) =>
      request.name === "dep" && request.importer.type === "cdn-module"
        ? { build: { target: "node", deps: ["peer@1.0.0"] } }
        : undefined,
  };
  const appSource = `
    import { state } from "dep@1.0.0";
    import { libraryState } from "lib@1.0.0";
    export const actual = state === libraryState;
  `;

  it("reports the two queries of one module in words, and the packages entry", async () => {
    const nodeBuild = unpkgProvider.buildPackageUrl("dep@1.0.0", {
      target: "node",
      deps: ["peer@1.0.0"],
    }).href;
    serve([
      cdnBody(`${unpkgEsm}/dep@1.0.0`, coreBody),
      cdnBody(
        `${unpkgEsm}/lib@1.0.0`,
        `export { state as libraryState } from "${unpkgEsm}/dep@1.0.0";`,
      ),
      cdnBody(nodeBuild, coreBody),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource, options);
    expect(valueOf(result)).toBe(false);
    expect(warningsOf(result)).toEqual([
      twoBuildsText({
        name: "dep",
        version: "1.0.0",
        first: "built with the default settings, which <stdin> imports",
        second: "built for node with deps peer@1.0.0, which lib@1.0.0 imports",
        entry: '{ target: "node", deps: ["peer@1.0.0"] }',
      }),
    ]);
  });

  it("does not report two subpaths of one package with two queries", async () => {
    serve([
      cdnBody(`${unpkgEsm}/dep@1.0.0/first`, coreBody),
      cdnBody(
        `${unpkgEsm}/lib@1.0.0`,
        `export { state as libraryState } from "${unpkgEsm}/dep@1.0.0/second";`,
      ),
      cdnBody(
        unpkgProvider.buildPackageUrl("dep@1.0.0/second", { target: "node", deps: ["peer@1.0.0"] })
          .href,
        coreBody,
      ),
    ]);
    const result = await buildCdnCase(
      appSource.replace('"dep@1.0.0"', '"dep@1.0.0/first"'),
      options,
    );
    expect(valueOf(result)).toBe(false);
  });
});

describe("the build that each CDN's module URL shows", () => {
  type Shown = Omit<CdnBuildFileVariant, "key"> | undefined;
  const cases: Array<{ name: string; provider: CdnProvider; url: string; shown: Shown }> = [
    {
      name: "esm.sh: a build file for the default target",
      provider: esmShProvider,
      url: `${esm}/react@19.1.0/es2022/react.mjs`,
      shown: {
        name: "react",
        version: "19.1.0",
        file: "react.mjs",
        settings: { target: "es2022" },
        defaultBuild: true,
      },
    },
    {
      name: "esm.sh: a file in a folder of a scoped package, for node",
      provider: esmShProvider,
      url: `${esm}/@scope/pkg@1.0.0-beta.1/node/cjs/server.production.mjs`,
      shown: {
        name: "@scope/pkg",
        version: "1.0.0-beta.1",
        file: "cjs/server.production.mjs",
        settings: { target: "node" },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: conditions, sorted by esm.sh",
      provider: esmShProvider,
      url: `${esm}/react@19.3.1/X-Y3JlYWN0LXNlcnZlcix3b3JrZXI/es2022/react.mjs`,
      shown: {
        name: "react",
        version: "19.3.1",
        file: "react.mjs",
        settings: { target: "es2022", conditions: ["react-server", "worker"] },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: deps and conditions on two lines, for node",
      provider: esmShProvider,
      url: `${esm}/zustand@5.0.3/X-ZHJlYWN0QDE5LjEuMApjd29ya2Vy/node/zustand.mjs`,
      shown: {
        name: "zustand",
        version: "5.0.3",
        file: "zustand.mjs",
        settings: { target: "node", deps: ["react@19.1.0"], conditions: ["worker"] },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: external and alias",
      provider: esmShProvider,
      url: `${esm}/zustand@5.1.0/${settingsSegment("ereact", "areact:preact/compat,a:b")}es2022/zustand.mjs`,
      shown: {
        name: "zustand",
        version: "5.1.0",
        file: "zustand.mjs",
        settings: {
          target: "es2022",
          external: ["react"],
          alias: { react: "preact/compat", a: "b" },
        },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: every dependency external",
      provider: esmShProvider,
      url: `${esm}/*zustand@5.1.0/es2022/zustand.mjs`,
      shown: {
        name: "zustand",
        version: "5.1.0",
        file: "zustand.mjs",
        settings: { target: "es2022", external: true },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: a development build has the file of the production build",
      provider: esmShProvider,
      url: `${esm}/react@19.1.0/es2022/react.development.mjs`,
      shown: {
        name: "react",
        version: "19.1.0",
        file: "react.mjs",
        settings: { target: "es2022", dev: true },
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: a line that the plugin cannot read is kept as written",
      provider: esmShProvider,
      url: `${esm}/react@19.1.0/${settingsSegment("zfuture", "cworker")}es2022/react.mjs`,
      shown: {
        name: "react",
        version: "19.1.0",
        file: "react.mjs",
        settings: { target: "es2022", conditions: ["worker"] },
        unreadSettings: "zfuture",
        defaultBuild: false,
      },
    },
    {
      name: "esm.sh: a package URL re-exports a build file and shows no build",
      provider: esmShProvider,
      url: `${esm}/react@19.1.0?target=node`,
      shown: undefined,
    },
    {
      name: "esm.sh: a package URL with a subpath shows no build",
      provider: esmShProvider,
      url: `${esm}/react-dom@19.1.0/server?target=node`,
      shown: undefined,
    },
    {
      name: "esm.sh: a published file shows no build",
      provider: esmShProvider,
      url: `${esm}/pkg@1.0.0/node/index.mjs?raw=true`,
      shown: undefined,
    },
    {
      name: "esm.sh: a replacement for a Node builtin has no package",
      provider: esmShProvider,
      url: `${esm}/node/process.mjs`,
      shown: undefined,
    },
    {
      name: "esm.unpkg.com: a module URL with no query is the default build of the entry",
      provider: unpkgProvider,
      url: "https://esm.unpkg.com/react@19.1.0",
      shown: { name: "react", version: "19.1.0", file: ".", settings: {}, defaultBuild: true },
    },
    {
      name: "esm.unpkg.com: each setting of the query, for a subpath",
      provider: unpkgProvider,
      url: "https://esm.unpkg.com/pkg@1.2.3/feature?alias=react%3Apreact%2Fcompat&conditions=b%2Ca&deps=x%401&dev=&external=*&target=node",
      shown: {
        name: "pkg",
        version: "1.2.3",
        file: "/feature",
        settings: {
          alias: { react: "preact/compat" },
          conditions: ["b", "a"],
          deps: ["x@1"],
          dev: true,
          external: true,
          target: "node",
        },
        defaultBuild: false,
      },
    },
    {
      name: "unpkg.com: a published file shows no build",
      provider: unpkgProvider,
      url: "https://unpkg.com/react@19.1.0/index.js",
      shown: undefined,
    },
  ];

  it.each(cases)("$name", ({ provider, url, shown }) => {
    const variant = provider.readBuildFileVariant?.(new URL(url));
    if (shown === undefined) {
      expect(variant).toBeUndefined();
      return;
    }
    expect(variant).toMatchObject(shown);
    expect(Object.keys(variant ?? {}).sort()).toEqual([...Object.keys(shown), "key"].sort());
  });

  it("gives two builds of one file two keys, and one build of two files one key", () => {
    const keyOf = (url: string) => esmShProvider.readBuildFileVariant?.(new URL(url))?.key;
    expect(keyOf(`${esm}/react@19.1.0/es2022/react.mjs`)).not.toBe(
      keyOf(`${esm}/react@19.1.0/node/react.mjs`),
    );
    expect(keyOf(`${esm}/react@19.1.0/es2022/react.mjs`)).not.toBe(
      keyOf(`${esm}/react@19.1.0/es2022/react.development.mjs`),
    );
    expect(keyOf(`${esm}/react@19.1.0/es2022/react.mjs`)).toBe(
      keyOf(`${esm}/react@19.1.0/es2022/jsx-runtime.mjs`),
    );
    const unpkgKeyOf = (url: string) => unpkgProvider.readBuildFileVariant?.(new URL(url))?.key;
    // The order of the parameters does not change the build.
    expect(unpkgKeyOf("https://esm.unpkg.com/pkg@1.0.0?target=node&dev=")).toBe(
      unpkgKeyOf("https://esm.unpkg.com/pkg@1.0.0?dev=&target=node"),
    );
  });

  it("is not read on jsDelivr, which has one build for each file", () => {
    expect(jsdelivrProvider.readBuildFileVariant).toBeUndefined();
  });
});
