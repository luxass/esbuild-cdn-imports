import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import type { BuildFailure, BuildOptions, Plugin } from "esbuild";
import { build, context } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, cdnModuleIds, readBuildValue, readWarningTexts } from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import type { SyntheticCdn, SyntheticPackageMode } from "./synthetic-cdn-packages";
import {
  syntheticCdnModes,
  syntheticCdns,
  syntheticImporterManifest,
  syntheticLibrary,
  syntheticManifest,
  syntheticModuleId,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// The rule under test: a bare import in a file of the user, with no version in the specifier
// and no `versions` pin, requests the range that the project's `package.json` declares. Each
// test writes a real project into a temporary directory and builds it with real esbuild. The
// request ledger is strict: each served route must be requested exactly once, so a request for
// `latest` where the project declares a range, or the reverse, fails the test.
const serve = useCdnHttp();

// Counts the reads of the plugin, which is the only reader of `package.json` files here.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];
const jsdelivrBuild: Options = { ...jsdelivr.options, mode: "cdn-build" };

let projectRoot = "";

beforeEach(async () => {
  // The real path, because esbuild names an importer by it.
  projectRoot = await realpath(await mkdtemp(join(tmpdir(), "cdn-imports-project-")));
  vi.mocked(readFile).mockClear();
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

function projectBuildOptions(entry: string, plugin: Options): BuildOptions {
  return {
    absWorkingDir: projectRoot,
    entryPoints: [join(projectRoot, entry)],
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(plugin)],
  };
}

/** Bundles an entry file of the temporary project with the real plugin. */
function buildProject(entry: string, plugin: Options, options: BuildOptions = {}) {
  return build({ ...projectBuildOptions(entry, plugin), ...options });
}

/** Runs a build that must fail and returns esbuild's failure with its errors. */
async function projectBuildFailure(entry: string, plugin: Options): Promise<BuildFailure> {
  try {
    await buildProject(entry, plugin);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

/** The paths that the plugin has read in this test, in the order of the reads. */
function filesRead(): string[] {
  return vi
    .mocked(readFile)
    .mock.calls.flatMap(([path]) => (typeof path === "string" ? [path] : []));
}

const dependencyBody = (version: string) => `export const version = ${JSON.stringify(version)};`;
const appSource = 'export { version as actual } from "dep";';

interface CdnAndMode {
  cdn?: SyntheticCdn;
  mode?: SyntheticPackageMode;
}

/** The routes of a request for `name@requested`, a range or a tag, which the CDN answers with `version`. */
function rangeRoutes(
  requested: string,
  version: string,
  { cdn = jsdelivr, mode = "cdn-build", name = "dep" }: CdnAndMode & { name?: string } = {},
) {
  return [
    syntheticManifest(cdn, name, requested, version),
    ...syntheticPackage(cdn, mode, `${name}@${version}`, dependencyBody(version), {
      manifest: false,
    }),
  ];
}

/** The routes of a request for the exact `dep@version`, about which the plugin asks the CDN nothing. */
function exactRoutes(version: string) {
  return syntheticPackage(jsdelivr, "cdn-build", `dep@${version}`, dependencyBody(version));
}

const dependencyId = (version: string) => jsdelivr.buildUrl(`dep@${version}`);

// The app imports only "a". "a" imports dep@^1.0.0 and then "b", and "b" imports dep@^2.0.0, so
// the build gets dep@1.4.0 first and dep@2.1.0 second in every run. Both are regular
// dependencies: without a reason to call dep shared, the plugin reports nothing.
const twoMajorsSource =
  'import { first, second } from "a@1.0.0"; export const actual = [first, second];';
function twoMajorsRoutes() {
  return [
    ...syntheticPackage(
      unpkg,
      "published",
      "a@1.0.0",
      'export { version as first } from "dep"; export { second } from "b";',
      { fields: { dependencies: { dep: "^1.0.0", b: "1.0.0" } } },
    ),
    ...syntheticPackage(unpkg, "published", "b@1.0.0", 'export { version as second } from "dep";', {
      fields: { dependencies: { dep: "^2.0.0" } },
    }),
    ...rangeRoutes("^1.0.0", "1.4.0", { cdn: unpkg, mode: "published" }),
    ...rangeRoutes("^2.0.0", "2.1.0", { cdn: unpkg, mode: "published" }),
  ];
}
const reportOfBothLibraries =
  'Two versions of one package are in the bundle: dep@1.4.0, which a@1.0.0 imports as dep@^1.0.0, and dep@2.1.0, which b@1.0.0 imports as dep@^2.0.0. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "2.1.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.';

describe.each(syntheticCdnModes)("the project's range on $name in mode $mode", ({ cdn, mode }) => {
  it("is what an import with no version and no pin requests", async () => {
    await writeProject({
      "package.json": { name: "app", dependencies: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    // `latest` is dep@2.1.0 on this CDN. The ledger has no route for it.
    serve(rangeRoutes("^1.0.0", "1.4.0", { cdn, mode }));
    const result = await buildProject("src/app.js", { ...cdn.options, mode });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([syntheticModuleId(cdn, mode, "dep@1.4.0")]);
  });

  it("gives the version that a library's compatible request reuses, with no pin", async () => {
    const libraryBody = (dependencySpecifier: string) =>
      `export { version as libraryVersion } from ${JSON.stringify(dependencySpecifier)};`;
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0", lib: "1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { libraryVersion } from "lib";
        export const actual = [version, libraryVersion];
      `,
    });
    serve([
      ...rangeRoutes("^1.0.0", "1.4.0", { cdn, mode }),
      // The library allows every version from 1.0.0. The CDN would answer its range with
      // dep@2.1.0, which the ledger does not serve: the range shares the project's version.
      ...syntheticLibrary(
        cdn,
        mode,
        "lib@1.0.0",
        { name: "dep", requested: ">=1.0.0" },
        libraryBody,
      ),
    ]);
    const result = await buildProject("src/app.js", { ...cdn.options, mode });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0"]);
    expect(cdnModuleIds(result)).toEqual(
      [syntheticModuleId(cdn, mode, "dep@1.4.0"), syntheticModuleId(cdn, mode, "lib@1.0.0")].sort(),
    );
  });
});

describe("the dependency fields of the project's package.json", () => {
  const fields = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const;

  it.each(fields)("reads a range from %s", async (field) => {
    await writeProject({
      "package.json": { [field]: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  // Each field declares its own major version. With the fields before it removed, a field wins
  // over every field after it.
  it.each(fields.map((field, index) => ({ field, major: index + 1, later: fields.slice(index) })))(
    "$field wins over the fields after it",
    async ({ major, later }) => {
      const manifest = Object.fromEntries(
        later.map((field) => [field, { dep: `^${fields.indexOf(field) + 1}.0.0` }]),
      );
      await writeProject({ "package.json": manifest, "src/app.js": appSource });
      serve(rangeRoutes(`^${major}.0.0`, `${major}.4.0`));
      const result = await buildProject("src/app.js", jsdelivrBuild);
      expect(readBuildValue(result)).toBe(`${major}.4.0`);
    },
  );

  it.each([
    { name: "a field that is not an object", manifest: { dependencies: "dep@^1.0.0" } },
    { name: "a field that is null", manifest: { dependencies: null } },
    { name: "a range that is not a string", manifest: { dependencies: { dep: 1 } } },
  ])("ignores $name", async ({ manifest }) => {
    await writeProject({ "package.json": manifest, "src/app.js": appSource });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
  });
});

describe("the version order for an import in a file of the user", () => {
  const declared = { dependencies: { dep: "^1.0.0" } };

  it.each([
    {
      name: "a versions pin wins over the version in the specifier and the project's range",
      versions: { dep: "4.0.0" },
      specifier: "dep@3.0.0",
      manifest: declared,
      routes: () => exactRoutes("4.0.0"),
      expected: "4.0.0",
    },
    {
      name: "a versions pin wins over the project's range",
      versions: { dep: "4.0.0" },
      specifier: "dep",
      manifest: declared,
      routes: () => exactRoutes("4.0.0"),
      expected: "4.0.0",
    },
    {
      name: "a versions pin that is a range wins over the project's range",
      versions: { dep: "^4.0.0" },
      specifier: "dep",
      manifest: declared,
      routes: () => rangeRoutes("^4.0.0", "4.2.0"),
      expected: "4.2.0",
    },
    {
      name: "an exact version in the specifier wins over the project's range",
      versions: undefined,
      specifier: "dep@3.0.0",
      manifest: declared,
      routes: () => exactRoutes("3.0.0"),
      expected: "3.0.0",
    },
    {
      name: "a range in the specifier wins over the project's range",
      versions: undefined,
      specifier: "dep@^3.0.0",
      manifest: declared,
      routes: () => rangeRoutes("^3.0.0", "3.5.0"),
      expected: "3.5.0",
    },
    {
      name: "a tag in the specifier wins over the project's range",
      versions: undefined,
      specifier: "dep@latest",
      manifest: declared,
      routes: () => rangeRoutes("latest", "2.1.0"),
      expected: "2.1.0",
    },
    {
      name: "the project's range wins over latest",
      versions: undefined,
      specifier: "dep",
      manifest: declared,
      routes: () => rangeRoutes("^1.0.0", "1.4.0"),
      expected: "1.4.0",
    },
    {
      name: "the project's exact version is requested as written",
      versions: undefined,
      specifier: "dep",
      manifest: { dependencies: { dep: "1.2.3" } },
      routes: () => exactRoutes("1.2.3"),
      expected: "1.2.3",
    },
    {
      name: "the project's tag is requested as written",
      versions: undefined,
      specifier: "dep",
      manifest: { dependencies: { dep: "next" } },
      routes: () => rangeRoutes("next", "5.0.0-rc.1"),
      expected: "5.0.0-rc.1",
    },
    {
      name: "a package that the project does not declare means latest",
      versions: undefined,
      specifier: "dep",
      manifest: { dependencies: { other: "^1.0.0" } },
      routes: () => rangeRoutes("latest", "2.1.0"),
      expected: "2.1.0",
    },
  ])("$name", async ({ versions, specifier, manifest, routes, expected }) => {
    await writeProject({
      "package.json": manifest,
      "src/app.js": `export { version as actual } from ${JSON.stringify(specifier)};`,
    });
    serve(routes());
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, versions });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe(expected);
    expect(cdnModuleIds(result)).toEqual([dependencyId(expected)]);
  });

  it("applies the project's range to a subpath import", async () => {
    await writeProject({
      "package.json": declared,
      "src/app.js": 'export { version as actual } from "dep/feature";',
    });
    serve([
      syntheticManifest(jsdelivr, "dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0/feature", dependencyBody("1.4.0")),
    ]);
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.4.0/feature")]);
  });

  it("applies the project's range to a require() call", async () => {
    await writeProject({
      "package.json": declared,
      "src/app.js": 'export const actual = require("dep").version;',
    });
    // The project declares the package, so it is shared: the require() gets a CommonJS view of
    // the build that an import gets, at the version of the project's range.
    serve([
      syntheticManifest(jsdelivr, "dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
    ]);
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.4.0")]);
  });

  it('applies the project\'s range to a require() call with mode: "published"', async () => {
    await writeProject({
      "package.json": declared,
      "src/app.js": 'export const actual = require("dep").version;',
    });
    serve([
      syntheticManifest(jsdelivr, "dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(jsdelivr, "published", "dep@1.4.0", 'exports.version = "1.4.0";', {
        manifest: false,
      }),
    ]);
    const result = await buildProject("src/app.js", { ...jsdelivr.options, mode: "published" });
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([jsdelivr.fileUrl("dep@1.4.0/index.js")]);
  });
});

describe("a range that a CDN cannot resolve", () => {
  it.each([
    "workspace:*",
    "workspace:^",
    "workspace:^1.0.0",
    "catalog:",
    "catalog:fixture",
    "file:../dep",
    "link:../dep",
    "git+https://github.com/owner/dep.git",
    "git://github.com/owner/dep.git#v1.0.0",
    "github:owner/dep",
    "owner/dep",
    "https://example.com/dep-1.0.0.tgz",
    "http://example.com/dep-1.0.0.tgz",
    "*",
    "",
    "  ",
  ])("counts %j as not declared, so the import means latest", async (range) => {
    await writeProject({
      "package.json": { dependencies: { dep: range } },
      "src/app.js": appSource,
    });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it("leaves the package to the next field that declares it", async () => {
    await writeProject({
      "package.json": {
        dependencies: { dep: "workspace:*" },
        devDependencies: { dep: "^1.0.0" },
      },
      "src/app.js": appSource,
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  it("does not make the package a shared package", async () => {
    // The app imports only "a". "a" and "b" need two major versions of dep, as a regular
    // dependency. `catalog:` declares nothing, so dep is not shared and nothing is reported.
    await writeProject({
      "package.json": { dependencies: { dep: "catalog:" } },
      "src/app.js": twoMajorsSource,
    });
    serve(twoMajorsRoutes());
    const result = await buildProject("src/app.js", unpkg.options);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
  });
});

describe("an npm: alias in the project's package.json", () => {
  it("requests the package that the alias names, at the range of the alias", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep";',
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0")]);
  });

  it("requests a scoped package and keeps the subpath of the import", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:@scope/dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep/feature";',
    });
    serve([
      syntheticManifest(jsdelivr, "@scope/dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(
        jsdelivr,
        "cdn-build",
        "@scope/dep@1.4.0/feature",
        dependencyBody("1.4.0"),
      ),
    ]);
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("@scope/dep@1.4.0/feature")]);
  });

  it("requests latest of the package when the alias names no version", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep" } },
      "src/app.js": 'export { version as actual } from "my-dep";',
    });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it.each<{ name: string; versions: Record<string, string> }>([
    { name: "the name in the import", versions: { "my-dep": "1.2.3" } },
    { name: "the package that the alias names", versions: { dep: "1.2.3" } },
  ])("a versions pin for $name wins over the range of the alias", async ({ versions }) => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep";',
    });
    serve(exactRoutes("1.2.3"));
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, versions });
    expect(readBuildValue(result)).toBe("1.2.3");
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.2.3")]);
  });

  it("does not apply to an import that names a version", async () => {
    await writeProject({
      "package.json": { dependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep@3.0.0";',
    });
    serve(syntheticPackage(jsdelivr, "cdn-build", "my-dep@3.0.0", dependencyBody("my-dep 3.0.0")));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("my-dep 3.0.0");
  });
});

describe("which package.json is the project's", () => {
  it("uses the nearest file at or above the directory of the importing file", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "packages/app/package.json": { dependencies: { dep: "^2.0.0" } },
      "packages/app/src/app.js": appSource,
    });
    serve(rangeRoutes("^2.0.0", "2.1.0"));
    const result = await buildProject("packages/app/src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it("uses the file in the directory of the importing file itself", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "packages/app/package.json": { dependencies: { dep: "^2.0.0" } },
      "packages/app/app.js": appSource,
    });
    serve(rangeRoutes("^2.0.0", "2.1.0"));
    const result = await buildProject("packages/app/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it("ends the search at the nearest file, also when that file has no entry for the package", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "packages/app/package.json": { name: "app", dependencies: { other: "^3.0.0" } },
      "packages/app/src/app.js": appSource,
    });
    // As in Node's package scope, the nearest file is the project. The root's range is not read.
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("packages/app/src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it("uses the parent's file for a nested directory that has none", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/features/deep/nested/app.js": appSource,
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/features/deep/nested/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  it("gives each file of the user the range of its own project", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { widgetVersion } from "../packages/widget/widget.js";
        export const actual = [version, widgetVersion];
      `,
      "packages/widget/package.json": { dependencies: { dep: "^2.0.0" } },
      "packages/widget/widget.js": 'export { version as widgetVersion } from "dep";',
    });
    serve([...rangeRoutes("^1.0.0", "1.4.0"), ...rangeRoutes("^2.0.0", "2.1.0")]);
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, duplicates: "ignore" });
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
  });

  it("reads each package.json path once in a build, for any number of files and imports", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0", other: "^1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { version as otherVersion } from "other";
        import { first } from "./a/first.js";
        import { second } from "./a/second.js";
        import { third } from "./b/third.js";
        export const actual = [version, otherVersion, first, second, third];
      `,
      "src/a/first.js": 'export { version as first } from "dep";',
      "src/a/second.js": 'export { version as second } from "other";',
      "src/b/third.js": 'export { version as third } from "dep";',
    });
    serve([
      ...rangeRoutes("^1.0.0", "1.4.0"),
      ...rangeRoutes("^1.0.0", "1.7.0", { name: "other" }),
    ]);
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.7.0", "1.4.0", "1.7.0", "1.4.0"]);
    const reads = filesRead()
      .filter((path) => path.startsWith(projectRoot) && path.endsWith("package.json"))
      .map((path) => relative(projectRoot, path).replaceAll("\\", "/"))
      .sort();
    // The walk upward stops at the first file, so nothing above the project is read.
    expect(reads).toEqual([
      "package.json",
      "src/a/package.json",
      "src/b/package.json",
      "src/package.json",
    ]);
  });

  it("declares nothing when no package.json exists at or above the file", async () => {
    await writeProject({ "src/app.js": appSource });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("2.1.0");
    // The walk reads each directory once, from the importing file up to the root of the file
    // system, and stops there. A package.json above the temporary directory would end it earlier.
    const walk: string[] = [];
    for (let directory = join(projectRoot, "src"); ; directory = dirname(directory)) {
      walk.push(join(directory, "package.json"));
      if (existsSync(walk.at(-1) ?? "") || dirname(directory) === directory) break;
    }
    expect(filesRead()).toEqual(walk);
  });

  it("uses the resolveDir of source from stdin", async () => {
    await writeProject({ "package.json": { dependencies: { dep: "^1.0.0" } } });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildCdnCase(appSource, jsdelivrBuild, {
      stdin: { contents: appSource, resolveDir: join(projectRoot, "src") },
    });
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  it("declares nothing for source from stdin without a resolveDir", async () => {
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildCdnCase(appSource, jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
  });

  // esbuild reads the package.json files above a file on disk itself, and fails the build for a
  // syntax error in one. Source from stdin has no file on disk, so the plugin is the only reader.
  it.each([
    { name: "JSON that is not valid", contents: "{ not json" },
    { name: "an empty file", contents: "" },
    { name: "a JSON array", contents: "[]" },
    { name: "a JSON string", contents: '"dep"' },
    { name: "JSON null", contents: "null" },
  ])("ignores a package.json that holds $name, and declares nothing", async ({ contents }) => {
    await writeProject({
      // The file that is not valid is the nearest one, so it still ends the search.
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "packages/app/package.json": contents,
    });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildCdnCase(appSource, jsdelivrBuild, {
      stdin: { contents: appSource, resolveDir: join(projectRoot, "packages", "app", "src") },
    });
    expect(readBuildValue(result)).toBe("2.1.0");
    const reads = filesRead();
    expect(reads).toContain(join(projectRoot, "packages", "app", "package.json"));
    expect(reads).not.toContain(join(projectRoot, "package.json"));
  });

  it("adds no error of its own when esbuild rejects the package.json beside an entry file", async () => {
    await writeProject({
      "package.json": "{ not json",
      "src/app.js": appSource,
    });
    // The plugin declares nothing for the file and goes on, so the import means latest.
    serve(rangeRoutes("latest", "2.1.0"));
    const failure = await projectBuildFailure("src/app.js", jsdelivrBuild);
    expect(failure.errors.map(({ text, pluginName }) => ({ text, pluginName }))).toEqual([
      { text: 'Expected string in JSON but found "not"', pluginName: "" },
    ]);
  });

  it("ignores a package.json path that is a directory", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "packages/app/package.json/keep.txt": "",
      "packages/app/src/app.js": appSource,
    });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("packages/app/src/app.js", jsdelivrBuild);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("2.1.0");
  });

  it("reads a package.json that starts with a byte order mark", async () => {
    await writeProject({
      "package.json": `\uFEFF${JSON.stringify({ dependencies: { dep: "^1.0.0" } })}`,
      "src/app.js": appSource,
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/app.js", jsdelivrBuild);
    expect(readBuildValue(result)).toBe("1.4.0");
  });
});

describe("packageJson: a path", () => {
  const nearerProject = {
    "package.json": { dependencies: { dep: "^2.0.0" } },
    "src/app.js": appSource,
  };

  it.each([
    { name: "a file, relative to absWorkingDir", path: () => "config/package.json" },
    { name: "a file with another name", path: () => "config/versions.json" },
    { name: "a directory, relative to absWorkingDir", path: () => "config" },
    { name: "a directory with a trailing slash", path: () => "./config/" },
    { name: "an absolute file", path: () => join(projectRoot, "config", "package.json") },
    { name: "an absolute directory", path: () => join(projectRoot, "config") },
  ])("reads $name, for every file of the user", async ({ path }) => {
    await writeProject({
      ...nearerProject,
      "config/package.json": { dependencies: { dep: "^1.0.0" } },
      "config/versions.json": { dependencies: { dep: "^1.0.0" } },
    });
    // The nearest package.json of the importing file declares dep@^2.0.0, and is not read.
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, packageJson: path() });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(filesRead()).not.toContain(join(projectRoot, "package.json"));
  });

  it("reads a path relative to the current directory when esbuild has no absWorkingDir", async () => {
    await writeProject({ "config/package.json": { dependencies: { dep: "^1.0.0" } } });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildCdnCase(appSource, {
      ...jsdelivrBuild,
      packageJson: relative(process.cwd(), join(projectRoot, "config")),
    });
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  it("applies to source from stdin without a resolveDir", async () => {
    await writeProject({ "package.json": { dependencies: { dep: "^1.0.0" } } });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const result = await buildCdnCase(appSource, { ...jsdelivrBuild, packageJson: projectRoot });
    expect(readBuildValue(result)).toBe("1.4.0");
  });

  const cannotRead = 'Cannot read the package.json that the "packageJson" option names: ';

  it("fails the build at its start when the file does not exist, and requests nothing", async () => {
    await writeProject(nearerProject);
    // No route is served: a request for dep would fail the ledger.
    const failure = await projectBuildFailure("src/app.js", {
      ...jsdelivrBuild,
      packageJson: "config/package.json",
    });
    expect(failure.errors.map(({ text }) => text)).toEqual([
      `${cannotRead}${join(projectRoot, "config", "package.json")}. The file does not exist.`,
    ]);
    // The error belongs to the build, not to one import.
    expect(failure.errors[0]?.location).toBeNull();
    expect(failure.errors[0]?.pluginName).toBe("esbuild-cdn-imports");
  });

  it("fails the build at its start when the directory holds no package.json", async () => {
    await writeProject({ ...nearerProject, "config/readme.txt": "" });
    const failure = await projectBuildFailure("src/app.js", {
      ...jsdelivrBuild,
      packageJson: "config",
    });
    expect(failure.errors.map(({ text }) => text)).toEqual([
      `${cannotRead}${join(projectRoot, "config", "package.json")}. The file does not exist.`,
    ]);
  });

  it.each([
    { name: "JSON that is not valid", contents: "{ not json", reason: "SyntaxError: " },
    {
      name: "a JSON array",
      contents: "[]",
      reason: "The file does not hold a JSON object.",
    },
  ])(
    "fails the build at its start when the file holds $name, and names the path",
    async ({ contents, reason }) => {
      await writeProject({ ...nearerProject, "config/package.json": contents });
      const failure = await projectBuildFailure("src/app.js", {
        ...jsdelivrBuild,
        packageJson: "config",
      });
      expect(failure.errors.map(({ text }) => text)).toEqual([
        expect.stringContaining(
          `${cannotRead}${join(projectRoot, "config", "package.json")}. ${reason}`,
        ),
      ]);
    },
  );
});

describe("packageJson: false", () => {
  it("reads no file, so the import means latest", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, packageJson: false });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("2.1.0");
    expect(vi.mocked(readFile)).not.toHaveBeenCalled();
  });
});

describe("a package that the project declares is a shared package", () => {
  it.each([
    { name: "a range", manifest: { dependencies: { dep: "^1.0.0" } } },
    { name: "a range in devDependencies", manifest: { devDependencies: { dep: "^2.0.0" } } },
    { name: "an npm: alias", manifest: { dependencies: { "my-dep": "npm:dep@^1.0.0" } } },
  ])(
    "is reported when a second version enters the build, declared by $name",
    async ({ manifest }) => {
      await writeProject({ "package.json": manifest, "src/app.js": twoMajorsSource });
      serve(twoMajorsRoutes());
      const result = await buildProject("src/app.js", unpkg.options);
      expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
      expect(readWarningTexts(result)).toEqual([reportOfBothLibraries]);
    },
  );

  it('fails the build with duplicates: "error"', async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": twoMajorsSource,
    });
    // The build stops at the import that brings the second version.
    serve(twoMajorsRoutes().filter(({ url }) => !url.includes("dep@2.1.0/index.js")));
    const failure = await projectBuildFailure("src/app.js", {
      ...unpkg.options,
      duplicates: "error",
    });
    expect(failure.errors.map(({ text }) => text)).toEqual([reportOfBothLibraries]);
  });

  it.each([
    { name: "packageJson: false", plugin: { packageJson: false }, manifest: { dep: "^1.0.0" } },
    { name: "a project that declares another package", plugin: {}, manifest: { other: "1.0.0" } },
  ])("is not reported with $name", async ({ plugin, manifest }) => {
    await writeProject({
      "package.json": { dependencies: manifest },
      "src/app.js": twoMajorsSource,
    });
    serve(twoMajorsRoutes());
    const result = await buildProject("src/app.js", { ...unpkg.options, ...plugin });
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
    expect(readWarningTexts(result)).toEqual([]);
  });

  it("is reported when its package.json is found after the build got both versions", async () => {
    // A second file of the user, in a project of its own that declares dep. esbuild loads it
    // only after the build has both versions: the route of dep@2.1.0 releases it.
    await writeProject({
      "src/app.js": `${twoMajorsSource} import "./late";`,
      "packages/widget/package.json": { dependencies: { dep: "^1.0.0" } },
    });
    let release = () => {};
    const bothVersionsInBuild = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lateUserFile: Plugin = {
      name: "late-user-file",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^\.\/late$/ }, () => ({
          path: "late.js",
          namespace: "late-user-file",
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "late-user-file" }, async () => {
          await bothVersionsInBuild;
          return {
            // It imports a package that the build already has, and not dep itself.
            contents: 'import "a@1.0.0";',
            loader: "js",
            resolveDir: join(projectRoot, "packages", "widget"),
          };
        });
      },
    };
    serve(
      twoMajorsRoutes().map((route) =>
        route.url === unpkg.fileUrl("dep@2.1.0/index.js")
          ? {
              ...route,
              response: () => {
                release();
                return route.response();
              },
            }
          : route,
      ),
    );
    const result = await buildProject("src/app.js", unpkg.options, {
      plugins: [lateUserFile, CDNImports(unpkg.options)],
    });
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
    expect(readWarningTexts(result)).toEqual([reportOfBothLibraries]);
    // The report is written at the import that made the package shared.
    expect(result.warnings[0]?.location?.file).toBe("late-user-file:late.js");
  });
});

describe("the project's range is not a pin for other requests", () => {
  it("lets a library that needs another major version get it, and reports both", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { libraryVersion } from "lib@1.0.0";
        export const actual = [version, libraryVersion];
      `,
    });
    serve([
      ...rangeRoutes("^1.0.0", "1.4.0", { cdn: unpkg, mode: "published" }),
      ...syntheticLibrary(
        unpkg,
        "published",
        "lib@1.0.0",
        { name: "dep", requested: "^2.0.0" },
        (specifier) => `export { version as libraryVersion } from ${JSON.stringify(specifier)};`,
      ),
      ...rangeRoutes("^2.0.0", "2.1.0", { cdn: unpkg, mode: "published" }),
    ]);
    const result = await buildProject("src/app.js", unpkg.options);
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
    // A pin that the library's range excludes gets the warning that names the pin. The project's
    // range gets the general report, which names the range as the request of the user's file.
    expect(readWarningTexts(result)).toEqual([
      'Two versions of one package are in the bundle: dep@1.4.0, which src/app.js imports as dep@^1.0.0, and dep@2.1.0, which lib@1.0.0 imports as dep@^2.0.0. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "2.1.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.',
    ]);
  });

  it("does not replace the exact version that a library's build names on another major line", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { libraryVersion } from "lib@1.0.0";
        export const actual = [version, libraryVersion];
      `,
    });
    serve([
      ...rangeRoutes("^1.0.0", "1.4.0"),
      ...syntheticLibrary(
        jsdelivr,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: "2.1.0" },
        (specifier) => `export { version as libraryVersion } from ${JSON.stringify(specifier)};`,
      ),
      // The plugin asks what the library declares. Its range excludes the project's version.
      syntheticImporterManifest(jsdelivr, "lib@1.0.0", { dependencies: { dep: "^2.0.0" } }),
      ...exactRoutes("2.1.0"),
    ]);
    const result = await buildProject("src/app.js", { ...jsdelivrBuild, duplicates: "ignore" });
    expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0"]);
  });

  it("replaces the exact version that a library's build names on the same major line", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": `
        import { version } from "dep";
        import { libraryVersion } from "lib@1.0.0";
        export const actual = [version, libraryVersion];
      `,
    });
    serve([
      ...rangeRoutes("^1.0.0", "1.4.0", { cdn: esmSh }),
      // esm.unpkg.com and jsDelivr name the version that was the newest when they made a build.
      ...syntheticLibrary(
        esmSh,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: "1.2.0" },
        (specifier) => `export { version as libraryVersion } from ${JSON.stringify(specifier)};`,
      ),
    ]);
    const result = await buildProject("src/app.js", { ...esmSh.options, mode: "cdn-build" });
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0"]);
  });
});

describe("rebuilds of one esbuild context", () => {
  it("reads the project's package.json again in each build", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    // The cache is off: this test checks that a rebuild starts from no state of the build before,
    // and its request ledger proves it with a request for every file.
    const watch = await context(
      projectBuildOptions("src/app.js", { ...jsdelivrBuild, cache: false }),
    );
    try {
      serve(rangeRoutes("^1.0.0", "1.4.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("1.4.0");
      serve.verify();

      await writeProject({ "package.json": { dependencies: { dep: "^2.0.0" } } });
      serve(rangeRoutes("^2.0.0", "2.1.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("2.1.0");
      serve.verify();

      // The file is gone, so nothing is declared.
      await rm(join(projectRoot, "package.json"));
      serve(rangeRoutes("latest", "3.0.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("3.0.0");
      serve.verify();

      // A new file nearer to the importing file is found.
      await writeProject({ "src/package.json": { dependencies: { dep: "^1.0.0" } } });
      serve(rangeRoutes("^1.0.0", "1.4.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("1.4.0");
    } finally {
      await watch.dispose();
    }
  });

  it("forgets which packages the project declared in the build before", async () => {
    await writeProject({
      "package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": twoMajorsSource,
    });
    // The cache is off: this test checks that a rebuild starts from no state of the build before,
    // and its request ledger proves it with a request for every file.
    const watch = await context(
      projectBuildOptions("src/app.js", { ...unpkg.options, cache: false }),
    );
    try {
      serve(twoMajorsRoutes());
      expect(readWarningTexts(await watch.rebuild())).toEqual([reportOfBothLibraries]);
      serve.verify();

      await writeProject({ "package.json": { dependencies: {} } });
      serve(twoMajorsRoutes());
      expect(readWarningTexts(await watch.rebuild())).toEqual([]);
    } finally {
      await watch.dispose();
    }
  });

  it("reads the file that a path names again, and recovers from its error", async () => {
    await writeProject({
      "config/package.json": { dependencies: { dep: "^1.0.0" } },
      "src/app.js": appSource,
    });
    const watch = await context(
      projectBuildOptions("src/app.js", { ...jsdelivrBuild, packageJson: "config" }),
    );
    try {
      serve(rangeRoutes("^1.0.0", "1.4.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("1.4.0");
      serve.verify();

      await writeProject({ "config/package.json": "{ not json" });
      await expect(watch.rebuild()).rejects.toMatchObject({
        errors: [
          {
            text: expect.stringContaining(
              `Cannot read the package.json that the "packageJson" option names: ${join(projectRoot, "config", "package.json")}. SyntaxError: `,
            ),
          },
        ],
      });
      serve.verify();

      await writeProject({ "config/package.json": { dependencies: { dep: "^2.0.0" } } });
      serve(rangeRoutes("^2.0.0", "2.1.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("2.1.0");
    } finally {
      await watch.dispose();
    }
  });
});

describe("the debug log", () => {
  it("names the package.json file and the range that an import takes from it", async () => {
    await writeProject({
      "package.json": { devDependencies: { "my-dep": "npm:dep@^1.0.0" } },
      "src/app.js": 'export { version as actual } from "my-dep";',
    });
    serve(rangeRoutes("^1.0.0", "1.4.0"));
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      await buildProject("src/app.js", { ...jsdelivrBuild, debug: true });
      expect(debug).toHaveBeenCalledWith(
        "[CDNImports]",
        "Version from the project's package.json:",
        {
          packageJson: join(projectRoot, "package.json"),
          import: "my-dep",
          field: "devDependencies",
          range: "npm:dep@^1.0.0",
          requested: "dep@^1.0.0",
        },
      );
    } finally {
      debug.mockRestore();
    }
  });

  it("names a package.json that it ignores, with the reason", async () => {
    await writeProject({ "package.json": "{ not json" });
    serve(rangeRoutes("latest", "2.1.0"));
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      await buildCdnCase(
        appSource,
        { ...jsdelivrBuild, debug: true },
        { stdin: { contents: appSource, resolveDir: projectRoot } },
      );
      expect(debug).toHaveBeenCalledWith(
        "[CDNImports]",
        "Ignored the project's package.json, which cannot be used:",
        {
          packageJson: join(projectRoot, "package.json"),
          reason: expect.stringContaining("SyntaxError: "),
        },
      );
    } finally {
      debug.mockRestore();
    }
  });
});
