import type { BuildResult } from "esbuild";
import { describe, expect, it } from "vitest";

import { applyEsbuildAlias, isAliasedFilePath } from "../../src/esbuild-alias-option";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else fails the test.
const serve = useCdnHttp();

const answer = "export const actual = 42;";
const alias = { react: "preact/compat" };

function expectCdnInputs(result: BuildResult, urls: string[]) {
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
  expect(inputs.sort()).toEqual(urls.map((url) => `cdn-imports:${url}`).sort());
}

function readBundleValue(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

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
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [compat]);
  });

  it("replaces the start of a subpath import", async () => {
    const runtime = `${npm}/preact@10.26.9/compat/jsx-runtime/+esm`;
    serve([cdnBody(runtime, answer)]);
    const result = await buildCdnCase(
      'export { actual } from "react/jsx-runtime";',
      { cdn: "jsdelivr", versions },
      { alias },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [runtime]);
  });

  // esbuild applies the alias first, and matches `external` against the target.
  it("leaves the target external when esbuild's external option lists it", async () => {
    const result = await buildCdnCase(
      'import "react";',
      { cdn: "jsdelivr", versions },
      { alias, external: ["preact"], format: "esm" },
    );
    expectCdnInputs(result, []);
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
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, compat]);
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
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, compat]);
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
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [entry, compat]);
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
    expect(readBundleValue(result)).toBe(true);
    expectCdnInputs(result, [library, compat]);
  });
});
