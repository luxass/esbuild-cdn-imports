import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BuildFailure, BuildOptions, Plugin } from "esbuild";
import { build, context } from "esbuild";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { cdnModuleIds, readBuildValue, readWarningTexts, readErrorTexts } from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import type { SyntheticCdn, SyntheticPackageMode } from "./synthetic-cdn-packages";
import {
  syntheticCdnModes,
  syntheticCdns,
  syntheticLibrary,
  syntheticManifest,
  syntheticModuleId,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// The rule under test: with the `lockfile` option, the exact version that a tag or range got is
// kept in a JSON file, and a later build uses it with no request for the tag or range. Each test
// writes a real project into a temporary directory and builds it with real esbuild. The request
// ledger is strict: each served route must be requested exactly once. So a test that serves no
// route for `dep@latest/package.json` proves that the build did not ask what `latest` means.
const serve = useCdnHttp();

// Counts the writes of the plugin. The helpers of this file use the synchronous functions of
// `node:fs`, so the plugin is the only caller of these two.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];
// A project has no `package.json` here unless a test writes one and turns the option on.
const jsdelivrBuild: Options = { ...jsdelivr.options, mode: "cdn-build", packageJson: false };
const defaultLockfile = "cdn-imports-lock.json";

let projectRoot = "";

beforeEach(() => {
  // The real path, because esbuild names an importer by it.
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-lockfile-")));
  vi.mocked(writeFile).mockClear();
  vi.mocked(rename).mockClear();
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

/** Writes files into the temporary project; an object is written as JSON. */
function writeProject(files: Record<string, string | object>): void {
  for (const [path, contents] of Object.entries(files)) {
    const file = join(projectRoot, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
}

/** Writes a lockfile with these entries into the temporary project, as a user would commit it. */
function writeLockfile(packages: Record<string, string>, path = defaultLockfile): void {
  writeProject({ [path]: { lockfileVersion: 1, packages } });
}

/** The text of a lockfile as the plugin writes it: two spaces and a final newline. The caller lists the keys in sorted order. */
function lockfileText(packages: Record<string, string>): string {
  return `${JSON.stringify({ lockfileVersion: 1, packages }, null, 2)}\n`;
}

function readLockfileText(path = defaultLockfile): string {
  return readFileSync(join(projectRoot, path), "utf8");
}

function lockfileExists(path = defaultLockfile): boolean {
  return existsSync(join(projectRoot, path));
}

/** The number of lockfile writes that the plugin has made in this test; each write ends with one rename. */
function lockfileWrites(): number {
  return vi.mocked(rename).mock.calls.length;
}

function projectBuildOptions(source: string, plugin: Options): BuildOptions {
  return {
    absWorkingDir: projectRoot,
    stdin: { contents: source, sourcefile: "app.js", resolveDir: join(projectRoot, "src") },
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(plugin)],
  };
}

/** Bundles source of the temporary project with the real plugin. */
function buildProject(source: string, plugin: Options, options: BuildOptions = {}) {
  return build({ ...projectBuildOptions(source, plugin), ...options });
}

/** Runs a build that must fail and returns esbuild's failure with its errors. */
async function projectBuildFailure(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<BuildFailure> {
  try {
    await buildProject(source, plugin, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

const dependencyBody = (version: string) => `export const version = ${JSON.stringify(version)};`;
const appSource = 'export { version as actual } from "dep";';

interface CdnAndMode {
  cdn?: SyntheticCdn;
  mode?: SyntheticPackageMode;
  name?: string;
}

/**
 * The routes of a build that asks the CDN what `name@requested` means: the `package.json` of the
 * tag or range, which names `version`, and the module. Published files read their entry from
 * that same `package.json`.
 */
function rangeRoutes(
  requested: string,
  version: string,
  { cdn = jsdelivr, mode = "cdn-build", name = "dep" }: CdnAndMode = {},
) {
  return [
    syntheticManifest(cdn, name, requested, version),
    ...syntheticPackage(cdn, mode, `${name}@${version}`, dependencyBody(version), {
      manifest: false,
    }),
  ];
}

/**
 * The routes of a build that knows the exact version: the module, and for published files the
 * `package.json` of the exact version. No route answers a tag or a range.
 */
function exactRoutes(
  version: string,
  { cdn = jsdelivr, mode = "cdn-build", name = "dep" }: CdnAndMode = {},
) {
  return syntheticPackage(cdn, mode, `${name}@${version}`, dependencyBody(version));
}

const libraryBody = (dependencySpecifier: string) =>
  `export { version as libraryVersion } from ${JSON.stringify(dependencySpecifier)};`;

describe("the first build with a lockfile", () => {
  it("writes the exact version of each tag and range, with sorted keys", async () => {
    serve([
      ...rangeRoutes("latest", "2.0.0", { name: "zeta" }),
      ...rangeRoutes("^1.0.0", "1.4.0"),
      ...rangeRoutes("next", "3.0.0-rc.1", { name: "@scope/alpha" }),
      ...exactRoutes("5.0.0", { name: "exact" }),
    ]);
    const result = await buildProject(
      `
        import { version as zeta } from "zeta";
        import { version as dep } from "dep@^1.0.0";
        import { version as alpha } from "@scope/alpha@next";
        import { version as exact } from "exact@5.0.0";
        export const actual = [zeta, dep, alpha, exact];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["2.0.0", "1.4.0", "3.0.0-rc.1", "5.0.0"]);
    // The exact format of the file. The exact request has no entry.
    expect(readLockfileText()).toBe(
      [
        "{",
        '  "lockfileVersion": 1,',
        '  "packages": {',
        '    "@scope/alpha@next": "3.0.0-rc.1",',
        '    "dep@^1.0.0": "1.4.0",',
        '    "zeta@latest": "2.0.0"',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(lockfileWrites()).toBe(1);
    // The temporary file that the write went through is gone.
    expect(readdirSync(projectRoot)).toEqual([defaultLockfile]);
  });

  it("writes no file when every request is exact", async () => {
    serve(exactRoutes("1.4.0"));
    const result = await buildProject('export { version as actual } from "dep@1.4.0";', {
      ...jsdelivrBuild,
      lockfile: true,
      versions: { other: "1.0.0" },
    });
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(lockfileExists()).toBe(false);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
  });

  it("writes no file without the option, which is off by default", async () => {
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject(appSource, jsdelivrBuild);
    expect(readBuildValue(result)).toBe("2.1.0");
    expect(readdirSync(projectRoot)).toEqual([]);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
  });

  it("uses the range of the project's package.json as the key", async () => {
    writeProject({
      "package.json": { dependencies: { dep: "^1.0.0", "my-alias": "npm:real@^3.0.0" } },
    });
    serve([...rangeRoutes("^1.0.0", "1.4.0"), ...rangeRoutes("^3.0.0", "3.2.0", { name: "real" })]);
    const source = `
      import { version as dep } from "dep";
      import { version as real } from "my-alias";
      export const actual = [dep, real];
    `;
    const plugin: Options = { ...jsdelivrBuild, packageJson: true, lockfile: true };
    expect(readBuildValue(await buildProject(source, plugin))).toEqual(["1.4.0", "3.2.0"]);
    // An `npm:` alias is stored under the package that is really published.
    expect(readLockfileText()).toBe(
      lockfileText({ "dep@^1.0.0": "1.4.0", "real@^3.0.0": "3.2.0" }),
    );
    serve.verify();

    // The second build asks for neither range.
    serve([...exactRoutes("1.4.0"), ...exactRoutes("3.2.0", { name: "real" })]);
    expect(readBuildValue(await buildProject(source, plugin))).toEqual(["1.4.0", "3.2.0"]);
  });
});

describe.each(syntheticCdnModes)("a lockfile on $name in mode $mode", ({ cdn, mode }) => {
  const plugin: Options = { ...cdn.options, mode, packageJson: false, lockfile: true };
  const source = `
    import { version as tag } from "dep";
    import { version as range } from "other@^1.0.0";
    export const actual = [tag, range];
  `;

  it("makes no request for a tag or a range in the second build", async () => {
    serve([
      ...rangeRoutes("latest", "2.1.0", { cdn, mode }),
      ...rangeRoutes("^1.0.0", "1.4.0", { cdn, mode, name: "other" }),
    ]);
    const first = await buildProject(source, plugin);
    expect(readBuildValue(first)).toEqual(["2.1.0", "1.4.0"]);
    expect(readLockfileText()).toBe(
      lockfileText({ "dep@latest": "2.1.0", "other@^1.0.0": "1.4.0" }),
    );
    serve.verify();

    // A CDN build needs no `package.json` at all now. Published files read the entry fields
    // from the `package.json` of the exact version, which is one request with no redirect.
    serve([
      ...exactRoutes("2.1.0", { cdn, mode }),
      ...exactRoutes("1.4.0", { cdn, mode, name: "other" }),
    ]);
    const second = await buildProject(source, plugin);
    expect(readWarningTexts(second)).toEqual([]);
    expect(readBuildValue(second)).toEqual(["2.1.0", "1.4.0"]);
    expect(cdnModuleIds(second)).toEqual(cdnModuleIds(first));
    // Nothing was added, so the file was written once, by the first build.
    expect(lockfileWrites()).toBe(1);
  });

  it("uses an entry where the CDN now has a newer version", async () => {
    // The lockfile was written when dep@1.4.0 was the newest. The CDN now answers `latest`
    // with dep@2.1.0, and the ledger has no route for that request.
    writeLockfile({ "dep@latest": "1.4.0" });
    serve(exactRoutes("1.4.0", { cdn, mode }));
    const result = await buildProject(appSource, plugin);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([syntheticModuleId(cdn, mode, "dep@1.4.0")]);
    expect(lockfileWrites()).toBe(0);
  });

  it("fails a frozen build on the import that has no entry, and requests nothing for it", async () => {
    writeLockfile({ "other@^1.0.0": "1.4.0" });
    // `other` has an entry and is built. `dep@latest` has none: no route answers it.
    serve(exactRoutes("1.4.0", { cdn, mode, name: "other" }));
    const failure = await projectBuildFailure(source, { ...plugin, lockfile: { frozen: true } });
    expect(readErrorTexts(failure)).toEqual([
      `Missing entry in the frozen lockfile: "dep@latest" is not in ${join(projectRoot, defaultLockfile)}. With "frozen" the plugin does not ask a CDN for the version of a tag or range. To add the entry, run the build once without "frozen".`,
    ]);
    expect(lockfileWrites()).toBe(0);
  });
});

describe("the order of the version rule with a lockfile", () => {
  const entries = { "dep@latest": "1.4.0", "dep@^1.0.0": "1.4.0" };

  it("a versions pin wins over an entry", async () => {
    writeLockfile(entries);
    serve(exactRoutes("2.0.0"));
    const result = await buildProject(appSource, {
      ...jsdelivrBuild,
      lockfile: true,
      versions: { dep: "2.0.0" },
    });
    expect(readBuildValue(result)).toBe("2.0.0");
    expect(readLockfileText()).toBe(JSON.stringify({ lockfileVersion: 1, packages: entries }));
  });

  it("an exact version in the import wins over an entry", async () => {
    writeLockfile(entries);
    serve(exactRoutes("3.0.0"));
    const result = await buildProject('export { version as actual } from "dep@3.0.0";', {
      ...jsdelivrBuild,
      lockfile: true,
    });
    expect(readBuildValue(result)).toBe("3.0.0");
    expect(lockfileWrites()).toBe(0);
  });

  it("a range in the import is its own key, beside the entry of the tag", async () => {
    writeLockfile(entries);
    serve(rangeRoutes("^3.0.0", "3.5.0"));
    const result = await buildProject('export { version as actual } from "dep@^3.0.0";', {
      ...jsdelivrBuild,
      lockfile: true,
    });
    expect(readBuildValue(result)).toBe("3.5.0");
    expect(readLockfileText()).toBe(
      lockfileText({ "dep@^1.0.0": "1.4.0", "dep@^3.0.0": "3.5.0", "dep@latest": "1.4.0" }),
    );
  });

  it("a version that the build already has wins over an entry, so the bundle keeps one copy", async () => {
    // The entry of the library's range names dep@1.2.0. The app imports dep@1.4.0, which the
    // range allows, so step 3 of the version rule answers before the lockfile is read.
    writeLockfile({ "dep@>=1.0.0": "1.2.0" });
    serve([
      ...exactRoutes("1.4.0"),
      ...syntheticLibrary(
        jsdelivr,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: ">=1.0.0" },
        libraryBody,
      ),
    ]);
    const result = await buildProject(
      `
        import { version } from "dep@1.4.0";
        import { libraryVersion } from "lib@1.0.0";
        export const actual = [version, libraryVersion];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0"]);
    // An entry changes only when the user deletes it.
    expect(lockfileWrites()).toBe(0);
  });
});

// The README says what a lockfile does not make stable: an exact version in a URL of a CDN
// build has no entry, and a version that the build already has wins over an entry. Here two
// libraries import dep, and the app does not. The build of `exact-lib` names dep@1.3.0, and the
// build of `range-lib` names dep@^1.2.0, which the lockfile gives dep@1.9.0. Each library
// imports the other one after dep, so the app's import decides which request comes first.
describe("the order of two requests with a lockfile", () => {
  const exactLibrary = (next: string) =>
    syntheticPackage(
      jsdelivr,
      "cdn-build",
      "exact-lib@1.0.0",
      `export { version as exact } from ${JSON.stringify(jsdelivr.buildImport("dep@1.3.0"))};${next}`,
    );
  const rangeLibrary = (next: string) =>
    syntheticPackage(
      jsdelivr,
      "cdn-build",
      "range-lib@1.0.0",
      `export { version as range } from ${JSON.stringify(jsdelivr.buildImport("dep@^1.2.0"))};${next}`,
    );
  const importOf = (name: string, id: string) =>
    ` export { ${name} } from ${JSON.stringify(jsdelivr.buildImport(id))};`;
  const plugin: Options = { ...jsdelivrBuild, lockfile: true };

  it("gives both libraries the exact version of the build URL when it comes first", async () => {
    writeLockfile({ "dep@^1.2.0": "1.9.0" });
    serve([
      ...exactLibrary(importOf("range", "range-lib@1.0.0")),
      ...rangeLibrary(""),
      ...exactRoutes("1.3.0"),
    ]);
    const result = await buildProject(
      'import { exact, range } from "exact-lib@1.0.0"; export const actual = [exact, range];',
      plugin,
    );
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.3.0", "1.3.0"]);
    // The entry stays as it is.
    expect(lockfileWrites()).toBe(0);
  });

  it("gives both libraries the version of the entry when the range comes first", async () => {
    writeLockfile({ "dep@^1.2.0": "1.9.0" });
    serve([
      ...rangeLibrary(importOf("exact", "exact-lib@1.0.0")),
      ...exactLibrary(""),
      ...exactRoutes("1.9.0"),
    ]);
    const result = await buildProject(
      'import { exact, range } from "range-lib@1.0.0"; export const actual = [exact, range];',
      plugin,
    );
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toEqual(["1.9.0", "1.9.0"]);
    expect(lockfileWrites()).toBe(0);
  });
});

describe.each(syntheticCdnModes)(
  "reuse inside one build with a lockfile on $name in mode $mode",
  ({ cdn, mode }) => {
    const plugin: Options = { ...cdn.options, mode, packageJson: false, lockfile: true };
    const library = () =>
      syntheticLibrary(cdn, mode, "lib@1.0.0", { name: "dep", requested: ">=1.0.0" }, libraryBody);
    const bothSource = `
      import { version } from "dep@^1.0.0";
      import { libraryVersion } from "lib@1.0.0";
      export const actual = [version, libraryVersion];
    `;
    const libraryOnlySource = 'export { libraryVersion as actual } from "lib@1.0.0";';
    const afterFirstBuild = { "dep@>=1.0.0": "1.4.0", "dep@^1.0.0": "1.4.0" };

    it("gives the library's range the app's version, and records an entry for that range too", async () => {
      // The CDN would answer the library's range with dep@2.1.0. The ledger has no such route:
      // the range shares the version of the app.
      serve([...rangeRoutes("^1.0.0", "1.4.0", { cdn, mode }), ...library()]);
      const result = await buildProject(bothSource, plugin);
      expect(readWarningTexts(result)).toEqual([]);
      expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0"]);
      expect(readLockfileText()).toBe(lockfileText(afterFirstBuild));
    });

    it("gives the same version when the library's range is the first request in a later build", async () => {
      // esbuild decides which of two requests comes first. Here the app no longer imports dep,
      // so the library's range is the first and only request. It has an entry from the build
      // above, so it still gets dep@1.4.0 and not the CDN's newest, also in a frozen build.
      writeLockfile(afterFirstBuild);
      for (const lockfile of [true, { frozen: true }]) {
        serve([...exactRoutes("1.4.0", { cdn, mode }), ...library()]);
        const result = await buildProject(libraryOnlySource, { ...plugin, lockfile });
        expect(readWarningTexts(result)).toEqual([]);
        expect(readBuildValue(result)).toBe("1.4.0");
        serve.verify();
      }
      expect(lockfileWrites()).toBe(0);
    });

    it("asks once for a tag that two importers request, and stores one entry", async () => {
      // The library does not declare dep, so its import means `latest`, like the app's.
      serve([
        ...rangeRoutes("latest", "2.1.0", { cdn, mode }),
        ...syntheticLibrary(
          cdn,
          mode,
          "lib@1.0.0",
          { name: "dep", requested: "latest", declared: false },
          libraryBody,
        ),
      ]);
      const result = await buildProject(
        `
          import { version } from "dep";
          import { libraryVersion } from "lib@1.0.0";
          export const actual = [version, libraryVersion];
        `,
        plugin,
      );
      expect(readBuildValue(result)).toEqual(["2.1.0", "2.1.0"]);
      expect(readLockfileText()).toBe(lockfileText({ "dep@latest": "2.1.0" }));
    });
  },
);

describe("a frozen build passes where step 3 of the version rule answers", () => {
  it("needs no entry for a range that shares a version in the build", async () => {
    writeLockfile({});
    serve([
      ...exactRoutes("1.4.0"),
      ...syntheticLibrary(
        jsdelivr,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: ">=1.0.0" },
        libraryBody,
      ),
    ]);
    const result = await buildProject(
      `
        import { version } from "dep@1.4.0";
        import { libraryVersion } from "lib@1.0.0";
        export const actual = [version, libraryVersion];
      `,
      { ...jsdelivrBuild, lockfile: { frozen: true } },
    );
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0"]);
    expect(readLockfileText()).toBe(JSON.stringify({ lockfileVersion: 1, packages: {} }));
  });
});

describe("entries that a build adds", () => {
  it("adds new packages and keeps the entries that it did not use", async () => {
    writeLockfile({ "unused@latest": "9.0.0", "dep@latest": "1.4.0" });
    serve([...exactRoutes("1.4.0"), ...rangeRoutes("latest", "3.0.0", { name: "added" })]);
    const result = await buildProject(
      `
        import { version } from "dep";
        import { version as added } from "added";
        export const actual = [version, added];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(readBuildValue(result)).toEqual(["1.4.0", "3.0.0"]);
    expect(readLockfileText()).toBe(
      lockfileText({ "added@latest": "3.0.0", "dep@latest": "1.4.0", "unused@latest": "9.0.0" }),
    );
  });

  it("does not write when nothing changed", async () => {
    serve(rangeRoutes("latest", "2.1.0"));
    await buildProject(appSource, { ...jsdelivrBuild, lockfile: true });
    serve.verify();
    const before = statSync(join(projectRoot, defaultLockfile), { bigint: true });
    vi.mocked(writeFile).mockClear();
    vi.mocked(rename).mockClear();

    serve(exactRoutes("2.1.0"));
    await buildProject(appSource, { ...jsdelivrBuild, lockfile: true });
    const after = statSync(join(projectRoot, defaultLockfile), { bigint: true });
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
    // The same file, not a new one that a rename put in its place.
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });

  it("loses no entry when builds that share the file run at the same time", async () => {
    // Each build starts with no lockfile and adds one package of its own.
    const names = ["one", "two", "three", "four", "five", "six"];
    serve(names.flatMap((name) => rangeRoutes("latest", "1.0.0", { name })));
    await Promise.all(
      names.map((name) =>
        buildProject(`export { version as actual } from ${JSON.stringify(name)};`, {
          ...jsdelivrBuild,
          lockfile: true,
        }),
      ),
    );
    expect(readLockfileText()).toBe(
      lockfileText({
        "five@latest": "1.0.0",
        "four@latest": "1.0.0",
        "one@latest": "1.0.0",
        "six@latest": "1.0.0",
        "three@latest": "1.0.0",
        "two@latest": "1.0.0",
      }),
    );
    expect(readdirSync(projectRoot)).toEqual([defaultLockfile]);
  });

  // This plugin stands before the CDN plugin, so its `onEnd` runs first: the lockfile changes
  // on disk after the build under test has read it and before that build writes it.
  const writesLockfileDuringBuild = (contents: string): Plugin => ({
    name: "writes-lockfile-during-build",
    setup(pluginBuild) {
      pluginBuild.onEnd(() => {
        writeFileSync(join(projectRoot, defaultLockfile), contents);
      });
    },
  });

  it("merges with what another build wrote in the meantime", async () => {
    writeLockfile({ "kept@latest": "1.0.0" });
    serve([...exactRoutes("1.0.0", { name: "kept" }), ...rangeRoutes("latest", "2.1.0")]);
    const otherBuild = {
      lockfileVersion: 1,
      packages: {
        // This build did not record this key, so the value on disk stays.
        "kept@latest": "1.1.0",
        // This build recorded this key, so its own answer wins.
        "dep@latest": "2.0.0",
        "other@latest": "7.0.0",
      },
    };
    const options = projectBuildOptions(
      `
        import { version as kept } from "kept";
        import { version } from "dep";
        export const actual = [kept, version];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    const result = await build({
      ...options,
      plugins: [writesLockfileDuringBuild(JSON.stringify(otherBuild)), ...(options.plugins ?? [])],
    });
    expect(readBuildValue(result)).toEqual(["1.0.0", "2.1.0"]);
    expect(readLockfileText()).toBe(
      lockfileText({ "dep@latest": "2.1.0", "kept@latest": "1.1.0", "other@latest": "7.0.0" }),
    );
  });

  it("fails the build and leaves the file alone when the file is no longer valid at the end", async () => {
    serve(rangeRoutes("latest", "2.1.0"));
    const options = projectBuildOptions(appSource, { ...jsdelivrBuild, lockfile: true });
    const failure = await build({
      ...options,
      plugins: [writesLockfileDuringBuild("{ not json"), ...(options.plugins ?? [])],
    }).then(
      () => undefined,
      (error: BuildFailure) => error,
    );
    expect(failure?.errors.map(({ text }) => text)).toEqual([
      expect.stringContaining(
        `Cannot update the lockfile that the "lockfile" option names: ${join(projectRoot, defaultLockfile)}. The file changed during the build and is not valid any more. SyntaxError: `,
      ),
    ]);
    expect(readLockfileText()).toBe("{ not json");
  });

  it("fails the build when the file cannot be written, and leaves no temporary file", async () => {
    writeLockfile({ "unused@latest": "9.0.0" });
    const before = readLockfileText();
    vi.mocked(rename).mockRejectedValueOnce(new Error("EACCES: permission denied"));
    serve(rangeRoutes("latest", "2.1.0"));
    const failure = await projectBuildFailure(appSource, { ...jsdelivrBuild, lockfile: true });
    expect(readErrorTexts(failure)).toEqual([
      `Cannot write the lockfile that the "lockfile" option names: ${join(projectRoot, defaultLockfile)}. Error: EACCES: permission denied`,
    ]);
    expect(failure.errors[0]?.pluginName).toBe("esbuild-cdn-imports");
    expect(readLockfileText()).toBe(before);
    expect(readdirSync(projectRoot)).toEqual([defaultLockfile]);
  });
});

describe("what a lockfile does not store", () => {
  it("stores no entry for a tag whose exact version the CDN does not give", async () => {
    serve([
      ...rangeRoutes("latest", "2.1.0", { name: "other" }),
      // Step 5 of the version rule: the `package.json` names no version, so the tag stays.
      syntheticManifest(jsdelivr, "dep", "next", undefined),
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@next", dependencyBody("next")),
    ]);
    const result = await buildProject(
      `
        import { version as other } from "other";
        import { version } from "dep@next";
        export const actual = [other, version];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(readBuildValue(result)).toEqual(["2.1.0", "next"]);
    expect(readWarningTexts(result)).toEqual([
      expect.stringContaining("Could not read the exact version of dep@next from jsDelivr"),
    ]);
    // The build passed, so the answer that it did get is stored.
    expect(readLockfileText()).toBe(lockfileText({ "other@latest": "2.1.0" }));
  });

  it("writes nothing when the build fails after a CDN gave no version", async () => {
    const notFound = () => new HttpResponse(null, { status: 404 });
    serve([
      ...rangeRoutes("latest", "2.1.0", { name: "other" }),
      { url: `${jsdelivr.base}/dep@next/package.json`, response: notFound },
      { url: jsdelivr.buildUrl("dep@next"), response: notFound },
    ]);
    const failure = await projectBuildFailure(
      `
        import { version as other } from "other";
        import { version } from "dep@next";
        export const actual = [other, version];
      `,
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(failure.errors).toHaveLength(1);
    expect(lockfileExists()).toBe(false);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
  });

  it("keeps the answers of a build that fails for another reason", async () => {
    serve(rangeRoutes("latest", "2.1.0"));
    const failure = await projectBuildFailure(
      'export { version as actual } from "dep"; import "./no-such-file.js";',
      { ...jsdelivrBuild, lockfile: true },
    );
    expect(readErrorTexts(failure)).toEqual([expect.stringContaining("./no-such-file.js")]);
    expect(readLockfileText()).toBe(lockfileText({ "dep@latest": "2.1.0" }));
  });
});

describe("frozen: true", () => {
  const frozen: Options = { ...jsdelivrBuild, lockfile: { frozen: true } };

  it("passes with a full file and does not write", async () => {
    writeLockfile({ "dep@latest": "1.4.0" });
    const before = statSync(join(projectRoot, defaultLockfile), { bigint: true });
    serve(exactRoutes("1.4.0"));
    const result = await buildProject(appSource, frozen);
    expect(readWarningTexts(result)).toEqual([]);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    expect(lockfileWrites()).toBe(0);
    const after = statSync(join(projectRoot, defaultLockfile), { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });

  it("names the missing entry, the file, and how to add the entry", async () => {
    writeProject({ "package.json": { dependencies: { react: "^19.1.0" } } });
    writeLockfile({ "react@latest": "19.3.1" });
    const before = readLockfileText();
    // No route is served: the range is not requested.
    const failure = await projectBuildFailure('import "react";', { ...frozen, packageJson: true });
    expect(readErrorTexts(failure)).toEqual([
      `Missing entry in the frozen lockfile: "react@^19.1.0" is not in ${join(projectRoot, defaultLockfile)}. With "frozen" the plugin does not ask a CDN for the version of a tag or range. To add the entry, run the build once without "frozen".`,
    ]);
    // The error belongs to the import.
    expect(failure.errors[0]?.location).toMatchObject({ file: "src/app.js", line: 1 });
    expect(failure.errors[0]?.pluginName).toBe("esbuild-cdn-imports");
    expect(readLockfileText()).toBe(before);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
  });

  it("reports each import that has no entry", async () => {
    writeLockfile({});
    const failure = await projectBuildFailure('import "dep"; import "other@^2.0.0";', frozen);
    expect(readErrorTexts(failure)).toEqual([
      expect.stringContaining('Missing entry in the frozen lockfile: "dep@latest" is not in '),
      expect.stringContaining('Missing entry in the frozen lockfile: "other@^2.0.0" is not in '),
    ]);
  });

  it("says that the file does not exist, and does not create it", async () => {
    const failure = await projectBuildFailure(appSource, frozen);
    expect(readErrorTexts(failure)).toEqual([
      `Missing entry in the frozen lockfile: "dep@latest" is not in ${join(projectRoot, defaultLockfile)}, which does not exist. With "frozen" the plugin does not ask a CDN for the version of a tag or range. To add the entry, run the build once without "frozen".`,
    ]);
    expect(readdirSync(projectRoot)).toEqual([]);
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
  });

  it("passes with no file when every request is exact", async () => {
    serve(exactRoutes("1.4.0"));
    const result = await buildProject('export { version as actual } from "dep@1.4.0";', frozen);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(readdirSync(projectRoot)).toEqual([]);
  });

  it("adds the entry in a build without frozen, as the error says", async () => {
    writeLockfile({});
    await projectBuildFailure(appSource, frozen);
    serve(rangeRoutes("latest", "2.1.0"));
    await buildProject(appSource, { ...jsdelivrBuild, lockfile: { frozen: false } });
    serve.verify();
    serve(exactRoutes("2.1.0"));
    expect(readBuildValue(await buildProject(appSource, frozen))).toBe("2.1.0");
  });
});

describe("a lockfile that is not valid", () => {
  const cannotRead = 'Cannot read the lockfile that the "lockfile" option names: ';

  it.each([
    { name: "text that is not JSON", contents: "{ not json", reason: "SyntaxError: " },
    { name: "an empty file", contents: "", reason: "SyntaxError: " },
    { name: "a JSON array", contents: "[]", reason: "The file does not hold a JSON object." },
    {
      name: "another lockfileVersion",
      contents: { lockfileVersion: 2, packages: {} },
      reason: '"lockfileVersion" is 2, and this version of the plugin reads only 1.',
    },
    {
      name: "no lockfileVersion",
      contents: { packages: { "dep@latest": "1.4.0" } },
      reason: '"lockfileVersion" is undefined, and this version of the plugin reads only 1.',
    },
    {
      name: "no packages",
      contents: { lockfileVersion: 1 },
      reason: '"packages" is not an object.',
    },
    {
      name: "packages that is a list",
      contents: { lockfileVersion: 1, packages: ["dep@latest"] },
      reason: '"packages" is not an object.',
    },
    {
      name: "a range as a value",
      contents: { lockfileVersion: 1, packages: { "dep@latest": "^1.4.0" } },
      reason:
        'The entry "dep@latest" in "packages" has the value "^1.4.0", which is not an exact version such as "19.1.0".',
    },
    {
      name: "a tag as a value",
      contents: { lockfileVersion: 1, packages: { "dep@^1.0.0": "latest" } },
      reason:
        'The entry "dep@^1.0.0" in "packages" has the value "latest", which is not an exact version such as "19.1.0".',
    },
    {
      name: "a value that is not a string",
      contents: { lockfileVersion: 1, packages: { "dep@latest": { version: "1.4.0" } } },
      reason:
        'The entry "dep@latest" in "packages" has the value {"version":"1.4.0"}, which is not an exact version such as "19.1.0".',
    },
    {
      name: "a key without a tag or range",
      contents: { lockfileVersion: 1, packages: { dep: "1.4.0" } },
      reason:
        'The key "dep" in "packages" is not a package name with a tag or range, such as "react@^19.1.0".',
    },
    {
      name: "a scoped key without a tag or range",
      contents: { lockfileVersion: 1, packages: { "@scope/dep": "1.4.0" } },
      reason:
        'The key "@scope/dep" in "packages" is not a package name with a tag or range, such as "react@^19.1.0".',
    },
  ])(
    "fails the build at its start for $name, names the path, and requests nothing",
    async ({ contents, reason }) => {
      writeProject({ [defaultLockfile]: contents });
      const before = readLockfileText();
      // No route is served: a request for dep would fail the ledger.
      const failure = await projectBuildFailure(appSource, { ...jsdelivrBuild, lockfile: true });
      expect(readErrorTexts(failure)).toEqual([
        expect.stringContaining(`${cannotRead}${join(projectRoot, defaultLockfile)}. ${reason}`),
      ]);
      // The error belongs to the build, not to one import.
      expect(failure.errors[0]?.location).toBeNull();
      expect(failure.errors[0]?.pluginName).toBe("esbuild-cdn-imports");
      expect(readLockfileText()).toBe(before);
      expect(vi.mocked(writeFile)).not.toHaveBeenCalled();
    },
  );

  it("fails the build at its start when the path names a directory", async () => {
    mkdirSync(join(projectRoot, defaultLockfile));
    const failure = await projectBuildFailure(appSource, { ...jsdelivrBuild, lockfile: true });
    expect(readErrorTexts(failure)).toEqual([
      expect.stringContaining(`${cannotRead}${join(projectRoot, defaultLockfile)}. Error: EISDIR`),
    ]);
  });

  it("fails a frozen build at its start in the same way", async () => {
    writeProject({ [defaultLockfile]: "{ not json" });
    const failure = await projectBuildFailure(appSource, {
      ...jsdelivrBuild,
      lockfile: { frozen: true },
    });
    expect(readErrorTexts(failure)).toEqual([
      expect.stringContaining(`${cannotRead}${join(projectRoot, defaultLockfile)}. SyntaxError: `),
    ]);
  });

  it("accepts a file that starts with a byte order mark", async () => {
    writeProject({ [defaultLockfile]: `\uFEFF${lockfileText({ "dep@latest": "1.4.0" })}` });
    serve(exactRoutes("1.4.0"));
    const result = await buildProject(appSource, { ...jsdelivrBuild, lockfile: true });
    expect(readBuildValue(result)).toBe("1.4.0");
  });
});

describe("the path of the lockfile", () => {
  const firstBuild = async (lockfile: Options["lockfile"], options: BuildOptions = {}) => {
    serve(rangeRoutes("latest", "2.1.0"));
    const result = await buildProject(appSource, { ...jsdelivrBuild, lockfile }, options);
    expect(readBuildValue(result)).toBe("2.1.0");
    serve.verify();
  };
  const secondBuild = async (lockfile: Options["lockfile"], options: BuildOptions = {}) => {
    serve(exactRoutes("2.1.0"));
    const result = await buildProject(appSource, { ...jsdelivrBuild, lockfile }, options);
    expect(readBuildValue(result)).toBe("2.1.0");
  };
  const expectedText = lockfileText({ "dep@latest": "2.1.0" });

  it("true means cdn-imports-lock.json in esbuild's absWorkingDir", async () => {
    await firstBuild(true);
    expect(readLockfileText("cdn-imports-lock.json")).toBe(expectedText);
    await secondBuild(true);
  });

  it("a relative path starts at esbuild's absWorkingDir, and its directory is created", async () => {
    await firstBuild("config/locks/versions.json");
    expect(readLockfileText("config/locks/versions.json")).toBe(expectedText);
    expect(lockfileExists()).toBe(false);
    await secondBuild("config/locks/versions.json");
  });

  it("an absolute path is used as written", async () => {
    // The working directory is another one, so the path does not start there.
    const elsewhere = join(projectRoot, "elsewhere", "lock.json");
    writeProject({ "work/keep.txt": "" });
    const options = { absWorkingDir: join(projectRoot, "work") };
    await firstBuild(elsewhere, options);
    expect(readFileSync(elsewhere, "utf8")).toBe(expectedText);
    expect(readdirSync(join(projectRoot, "work"))).toEqual(["keep.txt"]);
    await secondBuild(elsewhere, options);
  });

  it("the object form names a path", async () => {
    await firstBuild({ path: "locks/app.json" });
    expect(readLockfileText("locks/app.json")).toBe(expectedText);
    // The same file, frozen.
    await secondBuild({ path: "locks/app.json", frozen: true });
  });

  it("the object form with no path means cdn-imports-lock.json", async () => {
    await firstBuild({});
    expect(readLockfileText("cdn-imports-lock.json")).toBe(expectedText);
    await secondBuild({ frozen: true });
  });

  it("a build without absWorkingDir uses the current directory", async () => {
    const currentDirectory = vi.spyOn(process, "cwd").mockReturnValue(projectRoot);
    try {
      const withoutWorkingDirectory = { absWorkingDir: undefined };
      await firstBuild(true, withoutWorkingDirectory);
      expect(readLockfileText("cdn-imports-lock.json")).toBe(expectedText);
      await secondBuild("./cdn-imports-lock.json", withoutWorkingDirectory);
    } finally {
      currentDirectory.mockRestore();
    }
  });
});

describe("a lockfile and the CDN of a package", () => {
  it("has no CDN in a key, so an entry answers the same request on another CDN", async () => {
    const source = `
      import { version } from "dep";
      import { version as other } from "other@^1.0.0";
      export const actual = [version, other];
    `;
    // dep comes from jsDelivr and `other` from esm.sh, in one build.
    serve([
      ...rangeRoutes("latest", "2.1.0"),
      ...rangeRoutes("^1.0.0", "1.4.0", { cdn: esmSh, name: "other" }),
    ]);
    const first = await buildProject(source, {
      ...jsdelivrBuild,
      lockfile: true,
      packages: { other: { cdn: "esm" } },
    });
    expect(readBuildValue(first)).toEqual(["2.1.0", "1.4.0"]);
    expect(readLockfileText()).toBe(
      lockfileText({ "dep@latest": "2.1.0", "other@^1.0.0": "1.4.0" }),
    );
    serve.verify();

    // The two packages change places, and UNPKG serves published files. No CDN is asked what
    // the tag or the range means.
    serve([
      ...exactRoutes("2.1.0", { cdn: esmSh }),
      ...exactRoutes("1.4.0", { cdn: unpkg, mode: "published", name: "other" }),
    ]);
    const second = await buildProject(source, {
      cdn: "esm",
      packageJson: false,
      lockfile: true,
      packages: { other: { cdn: "unpkg" } },
    });
    expect(readBuildValue(second)).toEqual(["2.1.0", "1.4.0"]);
    expect(lockfileWrites()).toBe(1);
  });
});

describe("rebuilds of one esbuild context with a lockfile", () => {
  it("reads the file again in each build, also after the user edited it", async () => {
    const lockfilePath = join(projectRoot, defaultLockfile);
    const watch = await context(
      // The cache is off: this test checks that a rebuild starts from no state of the build before,
      // and its request ledger proves it with a request for every file.
      projectBuildOptions(appSource, { ...jsdelivrBuild, lockfile: true, cache: false }),
    );
    try {
      serve(rangeRoutes("latest", "2.1.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("2.1.0");
      expect(readLockfileText()).toBe(lockfileText({ "dep@latest": "2.1.0" }));
      serve.verify();

      // The second build of the context has the entry that the first one wrote.
      serve(exactRoutes("2.1.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("2.1.0");
      expect(lockfileWrites()).toBe(1);
      serve.verify();

      // The user sets another version by hand.
      writeLockfile({ "dep@latest": "1.4.0" });
      serve(exactRoutes("1.4.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("1.4.0");
      serve.verify();

      // A file that is not valid fails that build, and nothing is requested.
      writeFileSync(lockfilePath, "{ not json");
      await expect(watch.rebuild()).rejects.toMatchObject({
        errors: [
          {
            text: expect.stringContaining(
              `Cannot read the lockfile that the "lockfile" option names: ${lockfilePath}. SyntaxError: `,
            ),
          },
        ],
      });
      serve.verify();

      // The user deletes the file to update every package: the CDN is asked again.
      rmSync(lockfilePath);
      serve(rangeRoutes("latest", "3.0.0"));
      expect(readBuildValue(await watch.rebuild())).toBe("3.0.0");
      expect(readLockfileText()).toBe(lockfileText({ "dep@latest": "3.0.0" }));
      expect(lockfileWrites()).toBe(2);
    } finally {
      await watch.dispose();
    }
  });

  it("asks the CDN again for an entry that the user deleted, and keeps the others", async () => {
    writeLockfile({ "dep@latest": "1.4.0", "other@latest": "1.0.0" });
    const source = `
      import { version } from "dep";
      import { version as other } from "other";
      export const actual = [version, other];
    `;
    // The cache is off: this test checks that a rebuild starts from no state of the build before,
    // and its request ledger proves it with a request for every file.
    const watch = await context(
      projectBuildOptions(source, { ...jsdelivrBuild, lockfile: true, cache: false }),
    );
    try {
      serve([...exactRoutes("1.4.0"), ...exactRoutes("1.0.0", { name: "other" })]);
      expect(readBuildValue(await watch.rebuild())).toEqual(["1.4.0", "1.0.0"]);
      serve.verify();

      writeLockfile({ "other@latest": "1.0.0" });
      serve([...rangeRoutes("latest", "2.1.0"), ...exactRoutes("1.0.0", { name: "other" })]);
      expect(readBuildValue(await watch.rebuild())).toEqual(["2.1.0", "1.0.0"]);
      expect(readLockfileText()).toBe(
        lockfileText({ "dep@latest": "2.1.0", "other@latest": "1.0.0" }),
      );
    } finally {
      await watch.dispose();
    }
  });
});
