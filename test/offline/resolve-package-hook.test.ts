import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BuildFailure, BuildOptions, BuildResult, Plugin } from "esbuild";
import { build, context } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Options, PackageResolveOverride, PackageResolveRequest } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import type { SyntheticCdn } from "./synthetic-cdn-packages";
import {
  cdnModuleIds,
  syntheticCdns,
  syntheticImporterManifest,
  syntheticLibrary,
  syntheticManifest,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// The `resolvePackage` hook is asked about every package request before the plugin selects a
// version and makes a plan. A package request has three entry points: an import in a file of
// the user, a bare import in a CDN module, and a package URL in a CDN build.
//
// The request ledger is strict: each served route must be requested exactly once, and a request
// for anything else fails the test. So a test proves by its routes what the hook changed: a
// request for a tag that the hook replaced, or for a module on the CDN that the hook left,
// fails the test.
const serve = useCdnHttp();

type ResolvePackageHook = NonNullable<Options["resolvePackage"]>;

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];

let projectRoot = "";

beforeEach(async () => {
  // The real path, because esbuild names an importer by it.
  projectRoot = await realpath(await mkdtemp(join(tmpdir(), "cdn-imports-hook-")));
});

afterEach(async () => {
  await rm(projectRoot, { recursive: true, force: true });
});

/** Writes files into the temporary project; an object is written as JSON. */
async function writeProject(files: Record<string, string | object>): Promise<void> {
  for (const [path, contents] of Object.entries(files)) {
    const file = join(projectRoot, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
}

/** Bundles an entry file of the temporary project with the real plugin. */
function buildProject(entry: string, plugin: Options, options: BuildOptions = {}) {
  return build({
    absWorkingDir: projectRoot,
    entryPoints: [join(projectRoot, entry)],
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(plugin)],
    ...options,
  });
}

/** Runs a build that must fail and returns esbuild's failure with its errors and warnings. */
async function buildFailureOf(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(source, plugin, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

/** A hook that keeps each request that it gets, and answers with `decide`. */
function recordingHook(decide: ResolvePackageHook = () => undefined) {
  const requests: PackageResolveRequest[] = [];
  const resolvePackage: ResolvePackageHook = (request) => {
    requests.push(request);
    return decide(request);
  };
  return { requests, resolvePackage };
}

/** The requests for one package, in the order in which the hook got them. */
function requestsFor(requests: PackageResolveRequest[], name: string): PackageResolveRequest[] {
  return requests.filter((request) => request.name === name);
}

function sortedByName(requests: PackageResolveRequest[]): PackageResolveRequest[] {
  return [...requests].sort((first, second) => first.name.localeCompare(second.name));
}

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function warningsOf(result: { warnings: { text: string }[] }): string[] {
  return result.warnings.map(({ text }) => text);
}

function errorsOf(failure: BuildFailure): string[] {
  return failure.errors.map(({ text }) => text);
}

/** The imports that esbuild left in the output, as the bundle writes them. */
function externalImportsOf(result: BuildResult): string[] {
  return Object.values(result.metafile?.outputs ?? {})
    .flatMap(({ imports }) => imports)
    .filter(({ external }) => external)
    .map(({ path }) => path)
    .sort();
}

/** Whether the request comes from the library `lib`, by the package of the importing CDN module. */
function isImportedByLib(request: PackageResolveRequest): boolean {
  return request.importer.type === "cdn-module" && request.importer.package?.name === "lib";
}

const dependencyBody = (version: string) => `export const version = ${JSON.stringify(version)};`;
const libraryBody = (dependencySpecifier: string) =>
  `export { version as libraryVersion } from ${JSON.stringify(dependencySpecifier)};`;
const appSource = 'export { version as actual } from "dep";';
// The app imports the package, and a library that imports it too.
const appAndLibrarySource = `
  import { version } from "dep@1.4.0";
  import { libraryVersion } from "lib@1.0.0";
  export const actual = [version, libraryVersion];
`;

describe("the request that the hook gets", () => {
  describe.each(syntheticCdns)("for an import in a file of the user, on $label", (cdn) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    const settings = { cdn: cdn.options.cdn, mode: "cdn-build", build: {} };

    it("names the package, its subpath, the kind, the file, the settings, and the version after a pin and after the project's range", async () => {
      await writeProject({
        "package.json": { dependencies: { ranged: "^2.0.0" } },
        "src/app.js": `
          import { version as pinned } from "pinned";
          import { version as ranged } from "ranged/feature";
          import { version as tagged } from "tagged";
          import { version as written } from "@scope/written@3.1.0/deep/file.js";
          export const actual = [pinned, ranged, tagged, written];
        `,
      });
      serve([
        ...syntheticPackage(cdn, "cdn-build", "pinned@1.0.0", dependencyBody("1.0.0")),
        syntheticManifest(cdn, "ranged", "^2.0.0", "2.3.0"),
        ...syntheticPackage(cdn, "cdn-build", "ranged@2.3.0/feature", dependencyBody("2.3.0")),
        syntheticManifest(cdn, "tagged", "latest", "4.0.0"),
        ...syntheticPackage(cdn, "cdn-build", "tagged@4.0.0", dependencyBody("4.0.0")),
        ...syntheticPackage(
          cdn,
          "cdn-build",
          "@scope/written@3.1.0/deep/file.js",
          dependencyBody("3.1.0"),
        ),
      ]);
      const hook = recordingHook();
      const result = await buildProject("src/app.js", {
        ...options,
        versions: { pinned: "1.0.0" },
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toEqual(["1.0.0", "2.3.0", "4.0.0", "3.1.0"]);
      const importer = { type: "user-file", path: join(projectRoot, "src/app.js") };
      const kind = "import-statement";
      expect(sortedByName(hook.requests)).toStrictEqual([
        {
          name: "@scope/written",
          version: "3.1.0",
          subpath: "/deep/file.js",
          kind,
          importer,
          settings,
        },
        { name: "pinned", version: "1.0.0", subpath: "", kind, importer, settings },
        { name: "ranged", version: "^2.0.0", subpath: "/feature", kind, importer, settings },
        { name: "tagged", version: "latest", subpath: "", kind, importer, settings },
      ]);
    });
  });

  it("names the kind of a require() call and of a dynamic import", async () => {
    serve([
      ...syntheticPackage(unpkg, "published", "required@1.0.0", "exports.version = 1;"),
      ...syntheticPackage(unpkg, "published", "dynamic@1.0.0", dependencyBody("1.0.0")),
    ]);
    const hook = recordingHook();
    await buildCdnCase(
      'export const actual = [require("required@1.0.0"), import("dynamic@1.0.0")];',
      { ...unpkg.options, resolvePackage: hook.resolvePackage },
    );
    expect(sortedByName(hook.requests).map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "dynamic", kind: "dynamic-import" },
      { name: "required", kind: "require-call" },
    ]);
  });

  it("names the kind of an @import rule in a stylesheet", async () => {
    serve([
      syntheticManifest(unpkg, "styled", "1.0.0", "1.0.0"),
      cdnBody(unpkg.fileUrl("styled@1.0.0/style.css"), "a { color: red }"),
    ]);
    const hook = recordingHook();
    await buildCdnCase(
      "",
      { ...unpkg.options, resolvePackage: hook.resolvePackage },
      {
        stdin: { contents: '@import "styled@1.0.0/style.css";', loader: "css" },
        format: undefined,
        globalName: undefined,
      },
    );
    expect(hook.requests).toStrictEqual([
      {
        name: "styled",
        version: "1.0.0",
        subpath: "/style.css",
        kind: "import-rule",
        importer: { type: "user-file", path: "<stdin>" },
        settings: { cdn: "unpkg", mode: "auto", build: {} },
      },
    ]);
  });

  it.each([
    { name: "<stdin> for source from stdin", stdin: {}, path: "<stdin>" },
    {
      name: "the sourcefile value when stdin has one",
      stdin: { sourcefile: "src/entry.js" },
      path: "src/entry.js",
    },
  ])("names a file of the user as esbuild names it: $name", async ({ stdin, path }) => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const hook = recordingHook();
    await buildCdnCase(
      "",
      { ...jsdelivr.options, resolvePackage: hook.resolvePackage },
      { stdin: { contents: 'import "dep@1.4.0";', ...stdin } },
    );
    expect(hook.requests.map(({ importer }) => importer)).toStrictEqual([
      { type: "user-file", path },
    ]);
  });

  it("names the real package of an npm: alias in the project's package.json", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep";',
    });
    serve([
      syntheticManifest(jsdelivr, "dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
    ]);
    const hook = recordingHook();
    const result = await buildProject("src/app.js", {
      ...jsdelivr.options,
      resolvePackage: hook.resolvePackage,
    });
    expect(valueOf(result)).toBe("1.4.0");
    expect(hook.requests.map(({ name, version }) => ({ name, version }))).toEqual([
      { name: "dep", version: "^1.0.0" },
    ]);
  });

  it('gives the package itself the subpath "" when the import ends with a slash', async () => {
    const hook = recordingHook(() => ({ external: true }));
    await buildCdnCase(
      'import "dep/";',
      { resolvePackage: hook.resolvePackage },
      { format: "esm" },
    );
    expect(hook.requests.map(({ name, subpath }) => ({ name, subpath }))).toEqual([
      { name: "dep", subpath: "" },
    ]);
  });

  describe.each(syntheticCdns)("for a bare import in a CDN module, on $label", (cdn) => {
    const options: Options = { ...cdn.options, mode: "published" };
    const settings = { cdn: cdn.options.cdn, mode: "published", build: {} };
    const libraryFile = {
      type: "cdn-module",
      url: cdn.fileUrl("lib@1.0.0/index.js"),
      package: { name: "lib", version: "1.0.0" },
    };

    it("names the range that the importing package declares, the subpath, and the package of the importing file", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "published",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          (dependency) => `export { version as actual } from "${dependency}/feature.js";`,
        ),
        syntheticManifest(cdn, "dep", "^1.2.0", "1.4.0"),
        cdnBody(cdn.fileUrl("dep@1.4.0/feature.js"), dependencyBody("1.4.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase('export { actual } from "lib@1.0.0";', {
        ...options,
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.4.0");
      expect(requestsFor(hook.requests, "dep")).toStrictEqual([
        {
          name: "dep",
          version: "^1.2.0",
          subpath: "/feature.js",
          kind: "import-statement",
          importer: libraryFile,
          settings,
        },
      ]);
    });

    it("names the version after a pin, and the kind of a require() call", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "published",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          (dependency) => `exports.actual = require("${dependency}").version;`,
        ),
        ...syntheticPackage(cdn, "published", "dep@1.3.0", 'exports.version = "1.3.0";'),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase('export { actual } from "lib@1.0.0";', {
        ...options,
        versions: { dep: "1.3.0" },
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.3.0");
      expect(requestsFor(hook.requests, "dep")).toStrictEqual([
        {
          name: "dep",
          version: "1.3.0",
          subpath: "",
          kind: "require-call",
          importer: libraryFile,
          settings,
        },
      ]);
    });

    it("names no package for a module from a host that is no CDN of the plugin", async () => {
      const widgetUrl = "https://modules.example.com/widget.js";
      serve([
        cdnBody(widgetUrl, 'export { version as actual } from "dep@1.4.0";'),
        ...syntheticPackage(cdn, "published", "dep@1.4.0", dependencyBody("1.4.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase(`export { actual } from "${widgetUrl}";`, {
        ...options,
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.4.0");
      // The import of the URL itself is no package request, so the hook is not asked about it.
      expect(hook.requests).toStrictEqual([
        {
          name: "dep",
          version: "1.4.0",
          subpath: "",
          kind: "import-statement",
          importer: { type: "cdn-module", url: widgetUrl },
          settings,
        },
      ]);
    });

    it("reads the package of a CDN build that has a bare import from the URL of the build", async () => {
      serve([
        cdnBody(cdn.buildUrl("lib@1.0.0"), 'export { version as actual } from "dep";'),
        syntheticManifest(cdn, "dep", "latest", "1.4.0"),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase('export { actual } from "lib@1.0.0";', {
        ...cdn.options,
        mode: "cdn-build",
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.4.0");
      expect(requestsFor(hook.requests, "dep")).toStrictEqual([
        {
          name: "dep",
          // A build has no `package.json` that declares a range, so the import means `latest`.
          version: "latest",
          subpath: "",
          kind: "import-statement",
          importer: {
            type: "cdn-module",
            url: cdn.buildUrl("lib@1.0.0"),
            package: { name: "lib", version: "1.0.0" },
          },
          settings: { ...settings, mode: "cdn-build" },
        },
      ]);
    });
  });

  describe.each(syntheticCdns)("for a package URL in a CDN build, on $label", (cdn) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    const settings = { cdn: cdn.options.cdn, mode: "cdn-build", build: {} };
    const libraryBuild = {
      type: "cdn-module",
      url: cdn.buildUrl("lib@1.0.0"),
      package: { name: "lib", version: "1.0.0" },
    };
    const librarySource = 'export { libraryVersion as actual } from "lib@1.0.0";';

    it("names the range in the URL, the subpath, and the package of the build", async () => {
      serve([
        cdnBody(cdn.buildUrl("lib@1.0.0"), libraryBody(cdn.buildImport("dep@^1.2.0/feature"))),
        syntheticManifest(cdn, "dep", "^1.2.0", "1.4.0"),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0/feature", dependencyBody("1.4.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase(librarySource, {
        ...options,
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.4.0");
      expect(requestsFor(hook.requests, "dep")).toStrictEqual([
        {
          name: "dep",
          version: "^1.2.0",
          subpath: "/feature",
          kind: "import-statement",
          importer: libraryBuild,
          settings,
        },
      ]);
    });

    it("names the version after a pin that the version in the URL allows", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "lib@1.0.0",
          { name: "dep", requested: "1.2.0" },
          libraryBody,
        ),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.3.0", dependencyBody("1.3.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase(librarySource, {
        ...options,
        versions: { dep: "1.3.0" },
        resolvePackage: hook.resolvePackage,
      });

      expect(valueOf(result)).toBe("1.3.0");
      expect(requestsFor(hook.requests, "dep")).toStrictEqual([
        {
          name: "dep",
          version: "1.3.0",
          subpath: "",
          kind: "import-statement",
          importer: libraryBuild,
          settings,
        },
      ]);
    });

    it("names no package for a build whose URL has no version", async () => {
      // A URL that the user wrote. Only a URL with a version names a package.
      const unversionedBuildUrl = cdn.buildUrl("lib");
      serve([
        cdnBody(unversionedBuildUrl, libraryBody(cdn.buildImport("dep@1.2.0"))),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.2.0", dependencyBody("1.2.0")),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase(
        `export { libraryVersion as actual } from "${unversionedBuildUrl}";`,
        { ...options, resolvePackage: hook.resolvePackage },
      );

      expect(valueOf(result)).toBe("1.2.0");
      expect(hook.requests).toStrictEqual([
        {
          name: "dep",
          version: "1.2.0",
          subpath: "",
          kind: "import-statement",
          importer: { type: "cdn-module", url: unversionedBuildUrl },
          settings,
        },
      ]);
    });
  });

  it("names the version that build.deps gives a package URL in a CDN build", async () => {
    const esm = esmSh.base;
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?deps=dep%401.5.0&target=es2022`,
        libraryBody("/dep@1.2.0?target=es2022"),
      ),
      cdnBody(`${esm}/dep@1.5.0?deps=dep%401.5.0&target=es2022`, dependencyBody("1.5.0")),
    ]);
    const hook = recordingHook();
    const result = await buildCdnCase('export { libraryVersion as actual } from "lib@1.0.0";', {
      cdn: "esm",
      build: { deps: ["dep@1.5.0"] },
      resolvePackage: hook.resolvePackage,
    });

    expect(valueOf(result)).toBe("1.5.0");
    expect(requestsFor(hook.requests, "dep").map(({ version }) => version)).toEqual(["1.5.0"]);
  });

  describe("the settings", () => {
    // The hook leaves each import external, so these builds request nothing.
    const leaveExternal = () => ({ external: true });
    const source = 'import "dep@1.0.0"; import "@scope/tool@1.0.0"; import "other@1.0.0";';

    it("are the global options with the packages entry of the package applied", async () => {
      const hook = recordingHook(leaveExternal);
      await buildCdnCase(
        source,
        {
          cdn: "esm",
          build: { deps: ["peer@1.0.0"], dev: true },
          packages: {
            dep: { cdn: "unpkg", mode: "cdn-build", build: { dev: false, target: "es2020" } },
            "@scope/*": { mode: "published" },
          },
          resolvePackage: hook.resolvePackage,
        },
        { format: "esm" },
      );

      expect(
        sortedByName(hook.requests).map(({ name, settings }) => ({ name, settings })),
      ).toStrictEqual([
        {
          name: "@scope/tool",
          settings: { cdn: "esm", mode: "published", build: { deps: ["peer@1.0.0"], dev: true } },
        },
        {
          name: "dep",
          settings: {
            cdn: "unpkg",
            mode: "cdn-build",
            build: { deps: ["peer@1.0.0"], dev: false, target: "es2020" },
          },
        },
        {
          name: "other",
          settings: { cdn: "esm", mode: "auto", build: { deps: ["peer@1.0.0"], dev: true } },
        },
      ]);
    });

    it('keep mode "auto" as configured, and add no defaults from esbuild\'s options', async () => {
      const hook = recordingHook(leaveExternal);
      await buildCdnCase(
        'import "dep@1.0.0";',
        { resolvePackage: hook.resolvePackage },
        { format: "esm", platform: "node", conditions: ["worker"] },
      );
      // The plan of a Node build is published files, with the target "node" for a CDN build.
      expect(hook.requests.map(({ settings }) => settings)).toStrictEqual([
        { cdn: "esm", mode: "auto", build: {} },
      ]);
    });

    it("are a copy: a hook that changes its request does not change the options", async () => {
      serve([
        cdnBody(`${esmSh.base}/dep@1.0.0?deps=peer%401.0.0&target=es2022`, dependencyBody("1.0.0")),
        cdnBody(
          `${esmSh.base}/other@1.0.0?deps=peer%401.0.0&target=es2022`,
          dependencyBody("1.0.0"),
        ),
      ]);
      const seen: unknown[] = [];
      const result = await buildCdnCase('import "dep@1.0.0"; import "other@1.0.0";', {
        cdn: "esm",
        build: { deps: ["peer@1.0.0"] },
        resolvePackage(request) {
          seen.push(structuredClone(request.settings));
          request.settings.cdn = "jsdelivr";
          request.settings.mode = "published";
          request.settings.build.deps?.push("changed@9.9.9");
          request.settings.build.dev = true;
        },
      });

      const settings = { cdn: "esm", mode: "auto", build: { deps: ["peer@1.0.0"] } };
      expect(seen).toStrictEqual([settings, settings]);
      expect(cdnModuleIds(result)).toEqual([
        `${esmSh.base}/dep@1.0.0?deps=peer%401.0.0&target=es2022`,
        `${esmSh.base}/other@1.0.0?deps=peer%401.0.0&target=es2022`,
      ]);
    });
  });
});

describe("a hook that returns nothing", () => {
  it.each<{ name: string; hook: ResolvePackageHook }>([
    { name: "undefined", hook: () => undefined },
    { name: "no value", hook: () => {} },
    // esbuild's own callbacks take null for "no result".
    { name: "null", hook: (() => null) as unknown as ResolvePackageHook },
    { name: "a promise of undefined", hook: async () => undefined },
    { name: "an empty object", hook: () => ({}) },
    {
      name: "an object whose fields are undefined",
      hook: () => ({ version: undefined, cdn: undefined, build: undefined }),
    },
  ])("leaves the request as it is: $name", async ({ hook }) => {
    serve([
      syntheticManifest(esmSh, "dep", "latest", "1.4.0"),
      ...syntheticPackage(esmSh, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
    ]);
    const result = await buildCdnCase(appSource, { ...esmSh.options, resolvePackage: hook });
    expect(valueOf(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([esmSh.buildUrl("dep@1.4.0")]);
  });
});

describe("the version that the hook returns", () => {
  it("wins over a versions pin, and the pin is not applied on top", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@2.0.0", dependencyBody("2.0.0")));
    const hook = recordingHook(() => ({ version: "2.0.0" }));
    const result = await buildCdnCase(appSource, {
      ...jsdelivr.options,
      versions: { dep: "1.0.0" },
      resolvePackage: hook.resolvePackage,
    });
    expect(valueOf(result)).toBe("2.0.0");
    // The hook saw the pin, and replaced it.
    expect(hook.requests.map(({ version }) => version)).toEqual(["1.0.0"]);
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@2.0.0")]);
  });

  it("wins over the version in the import", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@2.0.0", dependencyBody("2.0.0")));
    const result = await buildCdnCase('export { version as actual } from "dep@1.0.0";', {
      ...jsdelivr.options,
      resolvePackage: () => ({ version: "2.0.0" }),
    });
    expect(valueOf(result)).toBe("2.0.0");
  });

  it("wins over the range of the project's package.json", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    serve([
      // The hook's range is the one that the CDN is asked about, not the project's.
      syntheticManifest(jsdelivr, "dep", "^2.0.0", "2.1.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@2.1.0", dependencyBody("2.1.0")),
    ]);
    const hook = recordingHook(() => ({ version: "^2.0.0" }));
    const result = await buildProject("src/app.js", {
      ...jsdelivr.options,
      resolvePackage: hook.resolvePackage,
    });
    expect(valueOf(result)).toBe("2.1.0");
    expect(hook.requests.map(({ version }) => version)).toEqual(["^1.0.0"]);
  });

  it("can be a tag, which the CDN resolves", async () => {
    serve([
      syntheticManifest(unpkg, "dep", "next", "3.0.0-beta.1"),
      ...syntheticPackage(unpkg, "published", "dep@3.0.0-beta.1", dependencyBody("3.0.0-beta.1"), {
        manifest: false,
      }),
    ]);
    const result = await buildCdnCase(appSource, {
      ...unpkg.options,
      resolvePackage: () => ({ version: "next" }),
    });
    expect(valueOf(result)).toBe("3.0.0-beta.1");
  });

  describe.each(syntheticCdns)("for a bare import in a published file, on $label", (cdn) => {
    const options: Options = { ...cdn.options, mode: "published" };

    it("wins over the range that the importing package declares", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "published",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          libraryBody,
        ),
        ...syntheticPackage(cdn, "published", "dep@2.0.0", dependencyBody("2.0.0")),
      ]);
      const result = await buildCdnCase('export { libraryVersion as actual } from "lib@1.0.0";', {
        ...options,
        resolvePackage: (request) => (request.name === "dep" ? { version: "2.0.0" } : undefined),
      });
      expect(valueOf(result)).toBe("2.0.0");
    });
  });

  describe.each(syntheticCdns)("for a package URL in a CDN build, on $label", (cdn) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    // The CDN made the library's build against dep@1.2.0. Without a hook, the library shares
    // the app's dep@1.4.0, because both are on one major line.
    const libraryBuild = syntheticLibrary(
      cdn,
      "cdn-build",
      "lib@1.0.0",
      { name: "dep", requested: "1.2.0" },
      libraryBody,
    );

    it("is used as written when it is exact, although the build has a version on the same major line", async () => {
      serve([
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        ...libraryBuild,
        ...syntheticPackage(cdn, "cdn-build", "dep@1.2.5", dependencyBody("1.2.5")),
      ]);
      // The hook changes the request of one importer only, so the bundle has two versions of a
      // package that the app imports. The report of duplicates says so.
      const result = await buildCdnCaseWithWarnings(appAndLibrarySource, {
        ...options,
        resolvePackage: (request) =>
          request.name === "dep" && isImportedByLib(request) ? { version: "1.2.5" } : undefined,
      });
      expect(valueOf(result)).toEqual(["1.4.0", "1.2.5"]);
      expect(warningsOf(result)).toEqual([
        'Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports, and dep@1.2.5, which lib@1.0.0 imports. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "1.2.5" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.',
      ]);
    });

    it("shares a version that the build has when it is a range, as any range does", async () => {
      // No route answers the range: the app's version satisfies it.
      serve([
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        ...libraryBuild,
      ]);
      const result = await buildCdnCase(appAndLibrarySource, {
        ...options,
        resolvePackage: (request) =>
          request.name === "dep" && isImportedByLib(request) ? { version: "^1.0.0" } : undefined,
      });
      expect(valueOf(result)).toEqual(["1.4.0", "1.4.0"]);
    });

    it('fails the build with duplicates: "error" when it brings a second version', async () => {
      serve([
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        ...libraryBuild,
      ]);
      const failure = await buildFailureOf(appAndLibrarySource, {
        ...options,
        duplicates: "error",
        resolvePackage: (request) =>
          request.name === "dep" && isImportedByLib(request) ? { version: "2.0.0" } : undefined,
      });
      expect(errorsOf(failure)).toEqual([
        expect.stringContaining(
          "Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports, and dep@2.0.0, which lib@1.0.0 imports.",
        ),
      ]);
    });
  });

  describe("beside a pin that does not apply to the request", () => {
    const pinConflict =
      '"versions" pins dep to 2.0.0, but lib depends on dep@^1.2.0. The bundle contains that version for it as well.';
    // The library declares dep@^1.2.0, which excludes the pin, so the pin rules leave the range.
    const library = () =>
      syntheticLibrary(
        unpkg,
        "published",
        "lib@1.0.0",
        { name: "dep", requested: "^1.2.0" },
        libraryBody,
      );
    const source = 'export { libraryVersion as actual } from "lib@1.0.0";';

    it("replaces the request, so the warning about the pin is not written", async () => {
      serve([
        ...library(),
        ...syntheticPackage(unpkg, "published", "dep@2.0.0", dependencyBody("2.0.0")),
      ]);
      const hook = recordingHook((request) =>
        request.name === "dep" ? { version: "2.0.0" } : undefined,
      );
      const result = await buildCdnCase(source, {
        ...unpkg.options,
        versions: { dep: "2.0.0" },
        resolvePackage: hook.resolvePackage,
      });
      expect(valueOf(result)).toBe("2.0.0");
      expect(requestsFor(hook.requests, "dep").map(({ version }) => version)).toEqual(["^1.2.0"]);
    });

    it("leaves the warning when the hook changes another field", async () => {
      serve([
        ...library(),
        syntheticManifest(unpkg, "dep", "^1.2.0", "1.4.0"),
        ...syntheticPackage(unpkg, "published", "dep@1.4.0", dependencyBody("1.4.0"), {
          manifest: false,
        }),
      ]);
      const result = await buildCdnCaseWithWarnings(source, {
        ...unpkg.options,
        versions: { dep: "2.0.0" },
        resolvePackage: (request) => (request.name === "dep" ? { mode: "published" } : undefined),
      });
      expect(valueOf(result)).toBe("1.4.0");
      expect(warningsOf(result)).toEqual([pinConflict]);
    });

    it("replaces the version that a CDN build names on another major line than the pin", async () => {
      serve([
        ...syntheticLibrary(
          jsdelivr,
          "cdn-build",
          "lib@1.0.0",
          { name: "dep", requested: "1.2.0" },
          libraryBody,
        ),
        // The pin rules run in front of the hook, and they read what the library declares.
        syntheticImporterManifest(jsdelivr, "lib@1.0.0", { dependencies: { dep: "^1.0.0" } }),
        ...syntheticPackage(jsdelivr, "cdn-build", "dep@2.0.0", dependencyBody("2.0.0")),
      ]);
      const hook = recordingHook((request) =>
        request.name === "dep" ? { version: "2.0.0" } : undefined,
      );
      const result = await buildCdnCase(source, {
        ...jsdelivr.options,
        mode: "cdn-build",
        versions: { dep: "2.0.0" },
        resolvePackage: hook.resolvePackage,
      });
      expect(valueOf(result)).toBe("2.0.0");
      expect(requestsFor(hook.requests, "dep").map(({ version }) => version)).toEqual(["1.2.0"]);
    });
  });
});

describe("the cdn, mode, and build that the hook returns", () => {
  it("cdn sends the request to another CDN, which also answers the version", async () => {
    serve([
      syntheticManifest(jsdelivr, "dep", "latest", "1.4.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "esm",
      resolvePackage: () => ({ cdn: "jsdelivr" }),
    });
    expect(valueOf(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.4.0")]);
  });

  it.each([
    { cdn: esmSh, mode: "published", moduleId: esmSh.fileUrl("dep@1.4.0/index.js") },
    { cdn: jsdelivr, mode: "published", moduleId: jsdelivr.fileUrl("dep@1.4.0/index.js") },
    { cdn: unpkg, mode: "cdn-build", moduleId: unpkg.buildUrl("dep@1.4.0") },
  ] as const)(
    "mode: $mode replaces the auto mode on $cdn.label",
    async ({ cdn, mode, moduleId }) => {
      serve(syntheticPackage(cdn, mode, "dep@1.4.0", dependencyBody("1.4.0")));
      const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
        ...cdn.options,
        resolvePackage: () => ({ mode }),
      });
      expect(valueOf(result)).toBe("1.4.0");
      expect(cdnModuleIds(result)).toEqual([moduleId]);
    },
  );

  it('mode: "cdn-build" gives a require() of a shared package a view of the build, not its namespace', async () => {
    // A build of a CommonJS package exports `module.exports` as its default, and the view
    // hands that on. The app's file requires the package, so it is shared.
    serve([
      cdnBody(esmSh.buildUrl("dep@1.4.0"), 'var dep = { version: "1.4.0" }; export default dep;'),
    ]);
    const result = await buildCdnCase('export const actual = require("dep@1.4.0").version;', {
      ...esmSh.options,
      mode: "published",
      resolvePackage: () => ({ mode: "cdn-build" }),
    });
    expect(valueOf(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([esmSh.buildUrl("dep@1.4.0")]);
  });

  it('mode: "published" gives a require() of a shared package published files', async () => {
    serve(syntheticPackage(esmSh, "published", "dep@1.4.0", 'exports.version = "1.4.0";'));
    const result = await buildCdnCase('export const actual = require("dep@1.4.0").version;', {
      ...esmSh.options,
      resolvePackage: () => ({ mode: "published" }),
    });
    expect(valueOf(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([esmSh.fileUrl("dep@1.4.0/index.js")]);
  });

  it("build is merged over the build settings of the package, key by key", async () => {
    const moduleId = `${esmSh.base}/dep@1.4.0?deps=peer%401.0.0&target=es2020`;
    serve([cdnBody(moduleId, dependencyBody("1.4.0"))]);
    const hook = recordingHook(() => ({ build: { dev: false, target: "es2020" } }));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
      cdn: "esm",
      build: { deps: ["peer@1.0.0"], dev: true },
      resolvePackage: hook.resolvePackage,
    });
    expect(hook.requests.map(({ settings }) => settings.build)).toStrictEqual([
      { deps: ["peer@1.0.0"], dev: true },
    ]);
    expect(cdnModuleIds(result)).toEqual([moduleId]);
  });

  it("win over the packages entry of the package", async () => {
    serve(syntheticPackage(unpkg, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const hook = recordingHook(() => ({ cdn: "unpkg", mode: "cdn-build" }));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
      cdn: "esm",
      packages: { dep: { cdn: "jsdelivr", mode: "published" } },
      resolvePackage: hook.resolvePackage,
    });
    expect(hook.requests.map(({ settings }) => settings)).toStrictEqual([
      { cdn: "jsdelivr", mode: "published", build: {} },
    ]);
    expect(cdnModuleIds(result)).toEqual([unpkg.buildUrl("dep@1.4.0")]);
  });

  it("leave the packages entry in place for a field that the hook does not return", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
      cdn: "esm",
      packages: { dep: { cdn: "jsdelivr", mode: "published" } },
      resolvePackage: () => ({ mode: "cdn-build" }),
    });
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.4.0")]);
  });

  it("combine with a version: one override sets the version, the CDN, the mode, and the build", async () => {
    const moduleId = "https://esm.unpkg.com/dep@2.0.0?target=es2020";
    serve([cdnBody(moduleId, dependencyBody("2.0.0"))]);
    const result = await buildCdnCase(appSource, {
      cdn: "jsdelivr",
      versions: { dep: "1.0.0" },
      resolvePackage: () => ({
        version: "2.0.0",
        cdn: "unpkg",
        mode: "cdn-build",
        build: { target: "es2020" },
      }),
    });
    expect(valueOf(result)).toBe("2.0.0");
    expect(cdnModuleIds(result)).toEqual([moduleId]);
  });

  describe.each(syntheticCdns)("for one importer only, on $label", (cdn) => {
    it("gives one package two modes, and the report of duplicates says so", async () => {
      serve([
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "lib@1.0.0",
          { name: "dep", requested: "1.4.0" },
          libraryBody,
        ),
        ...syntheticPackage(cdn, "published", "dep@1.4.0", dependencyBody("1.4.0")),
      ]);
      const result = await buildCdnCaseWithWarnings(appAndLibrarySource, {
        ...cdn.options,
        mode: "cdn-build",
        resolvePackage: (request) =>
          request.name === "dep" && isImportedByLib(request) ? { mode: "published" } : undefined,
      });
      expect(valueOf(result)).toEqual(["1.4.0", "1.4.0"]);
      expect(cdnModuleIds(result)).toEqual(
        [
          cdn.buildUrl("dep@1.4.0"),
          cdn.buildUrl("lib@1.0.0"),
          cdn.fileUrl("dep@1.4.0/index.js"),
        ].sort(),
      );
      expect(warningsOf(result)).toEqual([
        'Two modes of one package are in the bundle: dep@1.4.0 as a CDN build, which <stdin> imports, and as published files, which lib@1.0.0 imports. The CDN build and the published files are two modules, so the bundle contains the package twice. To load the published files everywhere, add packages: { "dep": { mode: "published" } } to the plugin options.',
      ]);
    });
  });
});

describe("the url that the hook returns", () => {
  const moduleUrl = "https://modules.example.com/builds/dep.js?build=7&min";

  it("is the module, on another host and with its query, with no version rule and no plan", async () => {
    // No `package.json` is requested, although the import means the tag `latest`.
    serve([cdnBody(moduleUrl, dependencyBody("from the URL"))]);
    const result = await buildCdnCase(appSource, {
      ...jsdelivr.options,
      resolvePackage: () => ({ url: moduleUrl }),
    });
    expect(valueOf(result)).toBe("from the URL");
    expect(cdnModuleIds(result)).toEqual([moduleUrl]);
  });

  it("is normalised, so that it names one module with an import of the same URL", async () => {
    serve([cdnBody(moduleUrl, dependencyBody("from the URL"))]);
    const result = await buildCdnCase(
      `
        import { version } from "dep";
        import { version as direct } from "${moduleUrl}";
        export const actual = [version, direct];
      `,
      {
        resolvePackage: () => ({
          url: "HTTPS://Modules.Example.com/builds/unused/../dep.js?build=7&min",
        }),
      },
    );
    expect(valueOf(result)).toEqual(["from the URL", "from the URL"]);
    expect(cdnModuleIds(result)).toEqual([moduleUrl]);
  });

  it("ends the request: the plugin reads no other field beside it", async () => {
    serve([cdnBody(moduleUrl, dependencyBody("from the URL"))]);
    const result = await buildCdnCase(appSource, {
      resolvePackage: () => ({
        url: moduleUrl,
        version: "9.9.9",
        cdn: "jsdelivr",
        mode: "published",
        external: false,
      }),
    });
    expect(cdnModuleIds(result)).toEqual([moduleUrl]);
  });

  it("is a module like any other: the hook is asked about the packages that it imports", async () => {
    serve([
      cdnBody(moduleUrl, 'export { version } from "./helper.js"; import "inner@1.0.0";'),
      cdnBody("https://modules.example.com/builds/helper.js", dependencyBody("from the helper")),
      ...syntheticPackage(jsdelivr, "cdn-build", "inner@1.0.0", ""),
    ]);
    const hook = recordingHook((request) =>
      request.name === "dep" ? { url: moduleUrl } : undefined,
    );
    const result = await buildCdnCase(appSource, {
      ...jsdelivr.options,
      resolvePackage: hook.resolvePackage,
    });
    expect(valueOf(result)).toBe("from the helper");
    expect(requestsFor(hook.requests, "inner").map(({ importer }) => importer)).toStrictEqual([
      { type: "cdn-module", url: moduleUrl },
    ]);
  });

  describe.each(syntheticCdns)("on $label", (cdn) => {
    it("replaces a bare import in a published file", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "published",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          libraryBody,
        ),
        cdnBody(moduleUrl, dependencyBody("from the URL")),
      ]);
      const result = await buildCdnCase('export { libraryVersion as actual } from "lib@1.0.0";', {
        ...cdn.options,
        mode: "published",
        resolvePackage: (request) => (request.name === "dep" ? { url: moduleUrl } : undefined),
      });
      expect(valueOf(result)).toBe("from the URL");
    });

    it("replaces a package URL in a CDN build", async () => {
      serve([
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          libraryBody,
        ),
        cdnBody(moduleUrl, dependencyBody("from the URL")),
      ]);
      const result = await buildCdnCase('export { libraryVersion as actual } from "lib@1.0.0";', {
        ...cdn.options,
        mode: "cdn-build",
        resolvePackage: (request) => (request.name === "dep" ? { url: moduleUrl } : undefined),
      });
      expect(valueOf(result)).toBe("from the URL");
      expect(cdnModuleIds(result)).toEqual([cdn.buildUrl("lib@1.0.0"), moduleUrl].sort());
    });
  });
});

describe("external: true from the hook", () => {
  const leaveDepExternal: ResolvePackageHook = (request) =>
    request.name === "dep" ? { external: true } : undefined;

  it("leaves the import in the bundle with the specifier as written, with and without a subpath", async () => {
    const result = await buildCdnCase(
      'import "dep"; import "dep/feature"; import "dep@1.4.0/deep/file.js";',
      { resolvePackage: leaveDepExternal },
      { format: "esm" },
    );
    expect(externalImportsOf(result)).toEqual(["dep", "dep/feature", "dep@1.4.0/deep/file.js"]);
    expect(result.outputFiles?.[0]?.text).toContain('import "dep/feature";');
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("keeps the alias that the user wrote for an npm: alias of the project", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'import "my-dep/feature";',
    });
    const result = await buildProject(
      "src/app.js",
      { resolvePackage: leaveDepExternal },
      { format: "esm", globalName: undefined },
    );
    expect(externalImportsOf(result)).toEqual(["my-dep/feature"]);
  });

  it("does nothing when it is false", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
      ...jsdelivr.options,
      resolvePackage: () => ({ external: false }),
    });
    expect(valueOf(result)).toBe("1.4.0");
  });

  describe.each(syntheticCdns)("on $label", (cdn) => {
    it("leaves a bare import of a published file external, as written", async () => {
      serve(
        syntheticLibrary(
          cdn,
          "published",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          (dependency) => `export * from "${dependency}/feature.js";`,
        ),
      );
      const result = await buildCdnCase(
        'export * from "lib@1.0.0";',
        { ...cdn.options, mode: "published", resolvePackage: leaveDepExternal },
        { format: "esm" },
      );
      expect(externalImportsOf(result)).toEqual(["dep/feature.js"]);
    });

    it("leaves a package URL of a CDN build external, as the package name and subpath", async () => {
      serve([
        cdnBody(
          cdn.buildUrl("lib@1.0.0"),
          `export * from "${cdn.buildImport("dep@^1.2.0")}"; export * from "${cdn.buildImport("dep@^1.2.0/feature")}";`,
        ),
      ]);
      const result = await buildCdnCase(
        'export * from "lib@1.0.0";',
        { ...cdn.options, mode: "cdn-build", resolvePackage: leaveDepExternal },
        { format: "esm" },
      );
      expect(externalImportsOf(result)).toEqual(["dep", "dep/feature"]);
    });
  });
});

describe("an asynchronous hook", () => {
  it("is awaited, and its override applies", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@2.0.0", dependencyBody("2.0.0")));
    const result = await buildCdnCase(appSource, {
      ...jsdelivr.options,
      async resolvePackage() {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { version: "2.0.0" };
      },
    });
    expect(valueOf(result)).toBe("2.0.0");
  });
});

describe("a hook that fails", () => {
  it("is a build error on the import when it throws, with the hook, the package, and the cause", async () => {
    const cause = new Error("no registry for dep");
    const failure = await buildFailureOf('import "dep/feature";', {
      resolvePackage() {
        throw cause;
      },
    });
    expect(errorsOf(failure)).toEqual([
      'The "resolvePackage" hook threw an error for dep@latest/feature: no registry for dep',
    ]);
    const [error] = failure.errors;
    expect(error?.location).toMatchObject({ file: "<stdin>", lineText: 'import "dep/feature";' });
    // The caller of the build gets the error itself, with the stack of the hook.
    expect(error?.detail).toBe(cause);
  });

  it("is a build error when it rejects", async () => {
    const failure = await buildFailureOf('import "dep@^1.0.0";', {
      resolvePackage: () => Promise.reject(new Error("the lookup timed out")),
    });
    expect(errorsOf(failure)).toEqual([
      'The "resolvePackage" hook threw an error for dep@^1.0.0: the lookup timed out',
    ]);
  });

  it("names the cause when the hook throws a value that is no Error", async () => {
    const failure = await buildFailureOf('import "dep";', {
      resolvePackage() {
        // eslint-disable-next-line no-throw-literal
        throw "not found";
      },
    });
    expect(errorsOf(failure)).toEqual([
      'The "resolvePackage" hook threw an error for dep@latest: not found',
    ]);
  });

  it("fails the import of a CDN module that it throws for, and no other import", async () => {
    serve(
      syntheticLibrary(
        jsdelivr,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: "1.2.0" },
        libraryBody,
      ),
    );
    const failure = await buildFailureOf('import "lib@1.0.0";', {
      ...jsdelivr.options,
      resolvePackage(request) {
        if (request.name === "dep") throw new Error("boom");
      },
    });
    expect(errorsOf(failure)).toEqual([
      'The "resolvePackage" hook threw an error for dep@1.2.0: boom',
    ]);
    expect(failure.errors[0]?.location?.file).toBe(`cdn-imports:${jsdelivr.buildUrl("lib@1.0.0")}`);
  });
});

describe("a return value that is not valid", () => {
  const esmTargets =
    '"es2015", "es2016", "es2017", "es2018", "es2019", "es2020", "es2021", "es2022", "es2023", "es2024", "esnext", "node", "deno", "denonext"';
  const unpkgTargets =
    '"es2015", "es2016", "es2017", "es2018", "es2019", "es2020", "es2021", "es2022", "es2023", "es2024", "esnext", "node"';
  const noObject = (value: string) =>
    `Unknown return value: ${value}. Return an object such as { cdn: "jsdelivr" }, or nothing.`;
  const jsdelivrBuild =
    'jsDelivr builds accept no options, but the "build" field is set for a package on jsDelivr. Remove it, or set "cdn" to "esm" or "unpkg" there.';
  const noUrl = (value: string) =>
    `Unknown URL in the "url" field: ${value}. Use an absolute http: or https: URL, such as "https://example.com/react.js".`;
  const noVersion = (value: string) =>
    `Unknown version in the "version" field: ${value}. Use an exact version, a range, or a tag, such as "19.1.0", "^19.0.0", or "latest".`;

  it.each<{ name: string; returned: unknown; options?: Options; cause: string }>([
    { name: "a string", returned: "jsdelivr", cause: noObject('"jsdelivr"') },
    { name: "a number", returned: 42, cause: noObject("42") },
    { name: "a boolean", returned: true, cause: noObject("true") },
    { name: "an array", returned: [{ cdn: "esm" }], cause: noObject('[{"cdn":"esm"}]') },
    { name: "a function", returned: () => ({}), cause: noObject("a function") },
    {
      name: "an unknown cdn",
      returned: { cdn: "skypack" },
      cause:
        'Unknown CDN name in the "cdn" field: "skypack". Use one of "esm", "jsdelivr", "unpkg".',
    },
    {
      name: "an unknown mode",
      returned: { mode: "raw" },
      cause:
        'Unknown package mode in the "mode" field: "raw". Use one of "auto", "cdn-build", "published".',
    },
    {
      name: "build for a package whose CDN is jsDelivr",
      options: { cdn: "jsdelivr" },
      returned: { build: { dev: true } },
      cause: jsdelivrBuild,
    },
    {
      name: "build beside cdn: jsdelivr",
      returned: { cdn: "jsdelivr", build: { dev: true } },
      cause: jsdelivrBuild,
    },
    {
      name: "a build target that esm.sh does not accept",
      returned: { build: { target: "es5" } },
      cause: `Unknown build target in the "build.target" field: "es5". esm.sh accepts ${esmTargets}.`,
    },
    {
      name: "a build target that the returned CDN does not accept",
      returned: { cdn: "unpkg", build: { target: "deno" } },
      cause: `Unknown build target in the "build.target" field: "deno". UNPKG accepts ${unpkgTargets}.`,
    },
    {
      name: "a cdn that does not accept the build target of the options",
      options: { cdn: "esm", build: { target: "deno" } },
      returned: { cdn: "unpkg" },
      cause: `Unknown build target in the "build.target" option, which the "cdn" field inherits: "deno". UNPKG accepts ${unpkgTargets}.`,
    },
    {
      name: "an unknown bundle value",
      returned: { build: { bundle: "bundle-deps" } },
      cause:
        'Unknown bundle setting in the "build.bundle" field: "bundle-deps". Use one of "bundle", "no-bundle".',
    },
    {
      name: "build that is no object",
      returned: { build: "dev" },
      cause:
        'Unknown build settings in the "build" field: "dev". Use an object such as { dev: true }.',
    },
    {
      name: "a url that is a path",
      returned: { url: "/vendor/dep.js" },
      cause: noUrl('"/vendor/dep.js"'),
    },
    { name: "a url that is a bare name", returned: { url: "dep.js" }, cause: noUrl('"dep.js"') },
    {
      name: "a url with another scheme",
      returned: { url: "file:///vendor/dep.js" },
      cause: noUrl('"file:///vendor/dep.js"'),
    },
    { name: "a url with no host", returned: { url: "https://" }, cause: noUrl('"https://"') },
    { name: "a url that is no string", returned: { url: 7 }, cause: noUrl("7") },
    {
      name: "url together with external",
      returned: { url: "https://example.com/dep.js", external: true },
      cause:
        'The "url" and "external" fields are both set. Return "url" to name the module, or external: true to leave the import in the bundle, not both.',
    },
    {
      name: "external that is no boolean",
      returned: { external: "yes" },
      cause: 'Unknown external setting in the "external" field: "yes". Use true or false.',
    },
    { name: "a version that is a number", returned: { version: 19 }, cause: noVersion("19") },
    { name: "an empty version", returned: { version: "" }, cause: noVersion('""') },
  ])("is a build error on the import: $name", async ({ returned, options, cause }) => {
    // The build stops at the import, so it requests nothing.
    const failure = await buildFailureOf('import "dep/feature";', {
      ...options,
      resolvePackage: () => returned as PackageResolveOverride,
    });
    expect(errorsOf(failure)).toEqual([
      `The "resolvePackage" hook returned an invalid value for dep@latest/feature: ${cause}`,
    ]);
    expect(failure.errors[0]?.location?.file).toBe("<stdin>");
  });

  it("accepts cdn: jsdelivr beside a build option that jsDelivr ignores, as a packages entry does", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', {
      cdn: "esm",
      build: { dev: true },
      resolvePackage: () => ({ cdn: "jsdelivr", build: {} }),
    });
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.4.0")]);
  });

  it("names the import of the CDN module whose request got the value", async () => {
    serve(
      syntheticLibrary(
        unpkg,
        "published",
        "lib@1.0.0",
        { name: "dep", requested: "^1.2.0" },
        libraryBody,
      ),
    );
    const failure = await buildFailureOf('import "lib@1.0.0";', {
      ...unpkg.options,
      resolvePackage: (request) =>
        request.name === "dep" ? ({ cdn: "npm" } as unknown as PackageResolveOverride) : undefined,
    });
    expect(errorsOf(failure)).toEqual([
      'The "resolvePackage" hook returned an invalid value for dep@^1.2.0: Unknown CDN name in the "cdn" field: "npm". Use one of "esm", "jsdelivr", "unpkg".',
    ]);
    expect(failure.errors[0]?.location?.file).toBe(
      `cdn-imports:${unpkg.fileUrl("lib@1.0.0/index.js")}`,
    );
  });
});

describe("how often the hook is called", () => {
  describe.each(syntheticCdns)("on $label", (cdn) => {
    it("is once for each request, also for a request that shares a version of the build", async () => {
      // Three files ask for `dep`. The first request gets the answer of the CDN. The builds of
      // the two libraries name versions that share it, so the plugin asks no CDN for them.
      serve([
        syntheticManifest(cdn, "dep", "latest", "1.4.0"),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "lib@1.0.0",
          { name: "dep", requested: "^1.2.0" },
          libraryBody,
        ),
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "other-lib@1.0.0",
          { name: "dep", requested: "1.3.0" },
          libraryBody,
        ),
      ]);
      const hook = recordingHook();
      const result = await buildCdnCase(
        `
          import { version } from "dep";
          import { libraryVersion } from "lib@1.0.0";
          import { libraryVersion as otherLibraryVersion } from "other-lib@1.0.0";
          export const actual = [version, libraryVersion, otherLibraryVersion];
        `,
        { ...cdn.options, mode: "cdn-build", resolvePackage: hook.resolvePackage },
      );

      expect(valueOf(result)).toEqual(["1.4.0", "1.4.0", "1.4.0"]);
      const askedBy = requestsFor(hook.requests, "dep").map(({ version, importer }) => ({
        version,
        importer: importer.type === "user-file" ? importer.path : importer.package?.name,
      }));
      expect(
        [...askedBy].sort((first, second) => first.version.localeCompare(second.version)),
      ).toEqual([
        { version: "^1.2.0", importer: "lib" },
        { version: "1.3.0", importer: "other-lib" },
        { version: "latest", importer: "<stdin>" },
      ]);
      expect(hook.requests).toHaveLength(5);
    });
  });

  it("is once for each file of the user that imports the package", async () => {
    await writeProject({
      "src/app.js": 'import "./other.js"; export { version as actual } from "dep@1.4.0";',
      "src/other.js": 'import "dep@1.4.0";',
    });
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const hook = recordingHook();
    await buildProject("src/app.js", { ...jsdelivr.options, resolvePackage: hook.resolvePackage });
    const paths = hook.requests.map(({ importer }) =>
      importer.type === "user-file" ? importer.path : importer.url,
    );
    expect(paths.sort()).toEqual([
      join(projectRoot, "src/app.js"),
      join(projectRoot, "src/other.js"),
    ]);
  });

  it("is again for each request of a rebuild: no answer is kept between builds", async () => {
    const answers = ["1.4.0", "2.0.0"];
    const hook = recordingHook(() => ({ version: answers.shift() }));
    const watch = await context({
      stdin: { contents: appSource },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports({ ...jsdelivr.options, resolvePackage: hook.resolvePackage })],
    });
    try {
      for (const version of ["1.4.0", "2.0.0"]) {
        serve(syntheticPackage(jsdelivr, "cdn-build", `dep@${version}`, dependencyBody(version)));
        const result = await watch.rebuild();
        expect(valueOf(result)).toBe(version);
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
    expect(hook.requests).toHaveLength(2);
  });
});

describe("what runs in front of the hook", () => {
  /** Stands in for esbuild's own resolution of a package that the plugin leaves alone. */
  const localPackages: Plugin = {
    name: "local-packages",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^local-dep$/ }, () => ({
        path: "local-dep",
        namespace: "local",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "local" }, () => ({
        contents: 'export const version = "local";',
      }));
    },
  };

  it("exclude: an excluded package never reaches the hook", async () => {
    serve(syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")));
    const hook = recordingHook();
    const result = await buildCdnCase(
      `
        import { version as local } from "local-dep";
        import { version } from "dep@1.4.0";
        export const actual = [local, version];
      `,
      {},
      {
        plugins: [
          CDNImports({
            ...jsdelivr.options,
            exclude: ["local-dep"],
            resolvePackage: hook.resolvePackage,
          }),
          localPackages,
        ],
      },
    );
    expect(valueOf(result)).toEqual(["local", "1.4.0"]);
    expect(hook.requests.map(({ name }) => name)).toEqual(["dep"]);
  });

  it("esbuild's external option: an external import never reaches the hook, in a file of the user or in a CDN module", async () => {
    serve([
      cdnBody(
        jsdelivr.buildUrl("lib@1.0.0"),
        'import "outside/feature"; export { version as libraryVersion } from "/npm/dep@1.4.0/+esm";',
      ),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
    ]);
    const hook = recordingHook();
    const result = await buildCdnCase(
      'import "outside"; export { libraryVersion as actual } from "lib@1.0.0";',
      { ...jsdelivr.options, resolvePackage: hook.resolvePackage },
      { format: "esm", external: ["outside"] },
    );
    expect(externalImportsOf(result)).toEqual(["outside", "outside/feature"]);
    expect(hook.requests.map(({ name }) => name).sort()).toEqual(["dep", "lib"]);
  });

  it("a Node builtin is no package request, so the hook is not asked about it", async () => {
    const hook = recordingHook();
    const result = await buildCdnCase(
      'import "node:fs"; import "path";',
      { resolvePackage: hook.resolvePackage },
      { format: "esm", platform: "node" },
    );
    expect(externalImportsOf(result)).toEqual(["node:fs", "path"]);
    expect(hook.requests).toEqual([]);
  });
});

describe("the two examples of the README", () => {
  it("sends every package of one scope to another CDN", async () => {
    serve([
      syntheticManifest(esmSh, "plain", "latest", "1.0.0"),
      ...syntheticPackage(esmSh, "cdn-build", "plain@1.0.0", dependencyBody("plain")),
      syntheticManifest(jsdelivr, "@scope/first", "latest", "2.0.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "@scope/first@2.0.0", dependencyBody("first")),
      syntheticManifest(jsdelivr, "@scope/second", "latest", "3.0.0"),
      ...syntheticPackage(
        jsdelivr,
        "cdn-build",
        "@scope/second@3.0.0/feature",
        dependencyBody("second"),
      ),
    ]);
    const result = await buildCdnCase(
      `
        import { version as plain } from "plain";
        import { version as first } from "@scope/first";
        import { version as second } from "@scope/second/feature";
        export const actual = [plain, first, second];
      `,
      {
        resolvePackage(request) {
          if (request.name.startsWith("@scope/")) {
            return { cdn: "jsdelivr" };
          }
        },
      },
    );
    expect(valueOf(result)).toEqual(["plain", "first", "second"]);
    expect(cdnModuleIds(result)).toEqual([
      jsdelivr.buildUrl("@scope/first@2.0.0"),
      jsdelivr.buildUrl("@scope/second@3.0.0/feature"),
      esmSh.buildUrl("plain@1.0.0"),
    ]);
  });

  describe.each(syntheticCdns)("on $label", (cdn) => {
    it("pins a package only when one library imports it", async () => {
      // The app and `modern-widgets` get React 19. `legacy-widgets` gets React 18.3.1 from the
      // hook, although its build names a version that would share the app's React.
      const widgetsBody = (name: string) => (react: string) =>
        `import { version } from "${react}"; export const ${name} = version;`;
      serve([
        syntheticManifest(cdn, "react", "latest", "19.3.1"),
        ...syntheticPackage(cdn, "cdn-build", "react@19.3.1", dependencyBody("19.3.1")),
        ...syntheticPackage(cdn, "cdn-build", "react@18.3.1", dependencyBody("18.3.1")),
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "legacy-widgets@1.0.0",
          { name: "react", requested: "19.0.0" },
          widgetsBody("legacy"),
        ),
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "modern-widgets@1.0.0",
          { name: "react", requested: "19.0.0" },
          widgetsBody("modern"),
        ),
      ]);
      const result = await buildCdnCaseWithWarnings(
        `
          import { version } from "react";
          import { legacy } from "legacy-widgets@1.0.0";
          import { modern } from "modern-widgets@1.0.0";
          export const actual = { app: version, legacy, modern };
        `,
        {
          ...cdn.options,
          mode: "cdn-build",
          resolvePackage(request) {
            const { importer } = request;
            if (
              request.name === "react" &&
              importer.type === "cdn-module" &&
              importer.package?.name === "legacy-widgets"
            ) {
              return { version: "18.3.1" };
            }
          },
        },
      );
      expect(valueOf(result)).toEqual({ app: "19.3.1", legacy: "18.3.1", modern: "19.3.1" });
      // The trade: one package has two versions, and the report of duplicates says so.
      expect(warningsOf(result)).toEqual([
        expect.stringContaining(
          "Two versions of one package are in the bundle: react@19.3.1, which <stdin> imports as react@latest, and react@18.3.1, which legacy-widgets@1.0.0 imports.",
        ),
      ]);
    });
  });
});
