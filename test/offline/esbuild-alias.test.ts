import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BuildOptions } from "esbuild";
import { describe, expect, it, afterEach, beforeEach } from "vitest";

import {
  applyEsbuildAlias,
  isAliasedFilePath,
  readAliasedSubpath,
} from "../../src/core/resolve/esbuild-alias";
import {
  buildCdnCase,
  readBuildValue,
  expectCdnModuleIds,
  buildCdnCaseWithWarnings,
  readCdnCaseValue,
  readBuildErrors,
  readBuildErrorTexts,
} from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else fails the test.
const serve = useCdnHttp();

const answer = "export const actual = 42;";

const alias = { react: "preact/compat" };

describe("applyEsbuildAlias", () => {
  it.each([
    { importPath: "react", target: "preact/compat" },
    { importPath: "react/jsx-runtime", target: "preact/compat/jsx-runtime" },
    { importPath: "react-dom", target: undefined },
    { importPath: "@scope/react", target: undefined },
  ])("gives $target for $importPath", ({ importPath, target }) => {
    expect(applyEsbuildAlias(alias, importPath)).toBe(target);
  });

  it("uses the longest key that matches", () => {
    const aliases = { pkg: "other", "pkg/feature": "feature-package" };
    expect(applyEsbuildAlias(aliases, "pkg/feature/file.js")).toBe("feature-package/file.js");
    expect(applyEsbuildAlias(aliases, "pkg/else")).toBe("other/else");
  });

  it("gives nothing without the option", () => {
    expect(applyEsbuildAlias(undefined, "react")).toBeUndefined();
  });

  it("tells a file path from a package", () => {
    expect(isAliasedFilePath("./shims/react.js")).toBe(true);
    expect(isAliasedFilePath("/projects/app/shims/react.js")).toBe(true);
    expect(isAliasedFilePath("preact/compat")).toBe(false);
    expect(isAliasedFilePath("@scope/pkg")).toBe(false);
  });
});

describe("esbuild's alias option", () => {
  const npm = "https://cdn.jsdelivr.net/npm";
  const esm = "https://esm.sh";
  const unpkg = "https://unpkg.com";
  const versions = { preact: "10.26.9" };

  it("replaces an import in a file of the user", async () => {
    const compat = `${npm}/preact@10.26.9/compat/+esm`;
    serve([cdnBody(compat, answer)]);
    const result = await buildCdnCase(
      'export { actual } from "react";',
      { cdn: "jsdelivr", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(42);
    expectCdnModuleIds(result, [compat]);
  });

  it("replaces the start of a subpath import", async () => {
    const runtime = `${npm}/preact@10.26.9/compat/jsx-runtime/+esm`;
    serve([cdnBody(runtime, answer)]);
    const result = await buildCdnCase(
      'export { actual } from "react/jsx-runtime";',
      { cdn: "jsdelivr", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(42);
    expectCdnModuleIds(result, [runtime]);
  });

  // esbuild applies the alias first, and matches `external` against the target.
  it("leaves the target external when esbuild's external option lists it", async () => {
    const result = await buildCdnCase(
      'import "react";',
      { cdn: "jsdelivr", versions },
      { alias, external: ["preact"], format: "esm" },
    );
    expectCdnModuleIds(result, []);
    expect(result.outputFiles?.[0]?.text).toContain('import "preact/compat"');
  });

  it("replaces a package that a jsDelivr build names by URL", async () => {
    const library = `${npm}/library@1.0.0/+esm`;
    const compat = `${npm}/preact@10.26.9/compat/+esm`;
    serve([
      cdnBody(library, 'export { actual } from "/npm/react@19.0.0/+esm";'),
      cdnBody(compat, answer),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "library@1.0.0";',
      { cdn: "jsdelivr", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(42);
    expectCdnModuleIds(result, [library, compat]);
  });

  it("replaces a package that an esm.sh build names by URL", async () => {
    const library = `${esm}/library@1.0.0?target=es2022`;
    const compat = `${esm}/preact@10.26.9/compat?target=es2022`;
    serve([
      cdnBody(library, 'export { actual } from "/react@>=18.0.0?target=es2022";'),
      cdnBody(compat, answer),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "library@1.0.0";',
      { cdn: "esm", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(42);
    expectCdnModuleIds(result, [library, compat]);
  });

  it("replaces a bare import in a published file, with the version of the project and not of the importer", async () => {
    const entry = `${unpkg}/library@1.0.0/index.js`;
    const compat = `${unpkg}/preact@10.26.9/compat/dist/compat.js`;
    serve([
      cdnManifest(`${unpkg}/library@1.0.0/package.json`, {
        name: "library",
        version: "1.0.0",
        main: "index.js",
        // The range of the importer is for React. The target of the alias is the project's choice.
        peerDependencies: { react: "^19.0.0" },
      }),
      cdnBody(entry, 'export { actual } from "react";'),
      cdnManifest(`${unpkg}/preact@10.26.9/package.json`, {
        name: "preact",
        version: "10.26.9",
        exports: { "./compat": "./compat/dist/compat.js" },
      }),
      cdnBody(compat, answer),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "library@1.0.0";',
      { cdn: "unpkg", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(42);
    expectCdnModuleIds(result, [entry, compat]);
  });

  it("gives the app and a library one module for the target", async () => {
    const library = `${npm}/library@1.0.0/+esm`;
    const compat = `${npm}/preact@10.26.9/compat/+esm`;
    serve([
      cdnBody(library, 'export { state as fromLibrary } from "/npm/react@19.0.0/+esm";'),
      cdnBody(compat, "export const state = {};"),
    ]);
    const result = await buildCdnCase(
      `import { state } from "preact/compat";
       import { fromLibrary } from "library@1.0.0";
       export const actual = state === fromLibrary;`,
      { cdn: "jsdelivr", versions },
      { alias },
    );
    expect(readBuildValue(result)).toBe(true);
    expectCdnModuleIds(result, [library, compat]);
  });
});

// esbuild's `alias` option and an import in a module from a CDN.
//
// The plugin applies `alias` itself for an import in a CDN module, and resolves the target in
// the working directory, as esbuild does (`src/core/resolve/cdn-module-import-resolver.ts`). The part of the
// import behind the alias key goes behind the target as written. That part is text of a
// package. Without a check, `react/../../../secret.txt` with the alias `react: "./shims/react"`
// or `react: "preact/compat"` made esbuild read any file that the build machine can read, and
// put it into the bundle: for the first alias through the file path, and for the second through
// the `node_modules` directory of the working directory. The plugin now checks that part like
// the subpath of a package request, so such an import is a build error.

const advice =
  'An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.';

let outside = "";

let workingDirectory = "";

beforeEach(() => {
  // A file beside the working directory, a file alias target in it, and a `node_modules`
  // directory, as each project has one.
  outside = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-alias-")));
  workingDirectory = join(outside, "work");
  mkdirSync(join(workingDirectory, "shims", "react"), { recursive: true });
  mkdirSync(join(workingDirectory, "node_modules", "preact", "compat"), { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "a secret of the build machine");
  writeFileSync(join(workingDirectory, "shims", "react", "index.js"), "export const actual = 1;");
  writeFileSync(
    join(workingDirectory, "shims", "react", "jsx-runtime.js"),
    "export const actual = 42;",
  );
});

afterEach(() => {
  rmSync(outside, { recursive: true, force: true });
});

/** Serves `dep@1.0.0` on unpkg.com with this source, and builds an app that imports it. */
function buildWithCdnModule(moduleSource: string, alias: BuildOptions["alias"]) {
  serve([
    cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
      name: "dep",
      version: "1.0.0",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/dep@1.0.0/index.js", moduleSource),
  ]);
  return buildCdnCaseWithWarnings(
    'export { actual } from "dep";',
    { cdn: "unpkg", versions: { dep: "1.0.0" }, packageJson: false, network: { hosts: "cdn" } },
    { absWorkingDir: workingDirectory, alias, loader: { ".txt": "text" } },
  );
}

describe("an import in a CDN module that an alias matches", () => {
  it.each([
    ["a file path", { react: "./shims/react" }, "react/../../../secret.txt"],
    ["a package", { react: "preact/compat" }, "react/../../../../secret.txt"],
    ["a package, with encoded dots", { react: "preact/compat" }, "react/%2e%2e/%2e%2e/secret.txt"],
    ["a file path, with a backslash", { react: "./shims/react" }, "react/..\\..\\..\\secret.txt"],
  ])(
    "is a build error when it leaves the target of %s, and reads no file",
    async (_label, alias, specifier) => {
      const errors = await readBuildErrors(
        buildWithCdnModule(
          `import text from ${JSON.stringify(specifier)}; export const actual = text;`,
          alias,
        ),
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]?.text).toMatch(
        /^Cannot import "react\/.+": the path ".+" has (?:a "\.\." segment|an encoded dot, slash, or backslash|a backslash)\. /u,
      );
      expect(errors[0]?.text).toContain(advice);
      // The error is on the import in the module from the CDN.
      expect(errors[0]?.location?.file).toBe("cdn-imports:https://unpkg.com/dep@1.0.0/index.js");
    },
  );

  it("still gets the file of a file alias for a subpath that stays in the target", async () => {
    const result = await buildWithCdnModule('export { actual } from "react/jsx-runtime";', {
      react: "./shims/react",
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("still gets the package of a package alias for a subpath that stays in the target", async () => {
    serve([
      cdnManifest("https://unpkg.com/preact@10.26.9/package.json", {
        name: "preact",
        version: "10.26.9",
        main: "./index.js",
      }),
      cdnBody(
        "https://unpkg.com/preact@10.26.9/compat/jsx-runtime.js",
        "export const actual = 42;",
      ),
    ]);
    serve([
      cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(
        "https://unpkg.com/dep@1.0.0/index.js",
        'export { actual } from "react/jsx-runtime.js";',
      ),
    ]);

    const result = await buildCdnCase(
      'export { actual } from "dep";',
      { cdn: "unpkg", versions: { dep: "1.0.0", preact: "10.26.9" }, packageJson: false },
      // No `node_modules` here: a package that is installed is requested from the CDN too.
      { absWorkingDir: outside, alias: { react: "preact/compat" } },
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("an import in the user's source that an alias matches", () => {
  it("is a build error when it leaves the target of a package alias", async () => {
    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(
        'import text from "react/../../../../secret.txt"; export const actual = text;',
        { cdn: "unpkg", packageJson: false },
        { absWorkingDir: workingDirectory, alias: { react: "preact/compat" } },
      ),
    );

    expect(texts).toEqual([
      `Cannot import "preact/compat/../../../../secret.txt": the path "/compat/../../../../secret.txt" has a ".." segment. ${advice}`,
    ]);
  });
});

describe("the part of an import behind the alias key", () => {
  const alias = { react: "preact/compat", "react/server": "./shims/server.js" };

  it.each([
    ["react", ""],
    ["react/jsx-runtime", "/jsx-runtime"],
    ["react/../x", "/../x"],
    ["react/server/edge", "/edge"],
  ])("is read from %s as %j", (importPath, subpath) => {
    expect(readAliasedSubpath(alias, importPath)).toBe(subpath);
  });

  it("is undefined for an import that no key matches", () => {
    expect(readAliasedSubpath(alias, "react-dom")).toBeUndefined();
    expect(readAliasedSubpath(undefined, "react")).toBeUndefined();
  });
});
