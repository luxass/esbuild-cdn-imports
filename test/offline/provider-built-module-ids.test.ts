import type { BuildResult } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else (a manifest, a HEAD probe) fails the test.
const serve = useCdnHttp();

const answer = "export const actual = 42;";

/** Checks that esbuild recorded exactly these URLs as CDN module IDs. */
function expectCdnInputs(result: BuildResult, urls: string[]) {
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
  expect(inputs.sort()).toEqual(urls.map((url) => `cdn-imports:${url}`).sort());
}

function readBundleValue(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

describe("jsDelivr provider-built imports", () => {
  const npm = "https://cdn.jsdelivr.net/npm";
  const jsdelivr = { cdn: "jsdelivr" } as const;

  it.each<{ specifier: string; versions: Record<string, string>; path: string }>([
    { specifier: "pkg@1.2.3", versions: {}, path: "pkg@1.2.3/+esm" },
    { specifier: "pkg@2.0.0-beta.3", versions: {}, path: "pkg@2.0.0-beta.3/+esm" },
    { specifier: "pkg@3.4.5+build.2", versions: {}, path: "pkg@3.4.5+build.2/+esm" },
    // A versions pin wins over the version written in the specifier.
    { specifier: "pkg@1.0.0", versions: { pkg: "1.2.3" }, path: "pkg@1.2.3/+esm" },
    { specifier: "pkg/hooks", versions: { pkg: "1.2.3" }, path: "pkg@1.2.3/hooks/+esm" },
    {
      specifier: "pkg/dist/file.js",
      versions: { pkg: "1.2.3" },
      path: "pkg@1.2.3/dist/file.js/+esm",
    },
    { specifier: "@fixture/pkg@1.2.3/hooks", versions: {}, path: "@fixture/pkg@1.2.3/hooks/+esm" },
  ])(
    "requests only $path for $specifier with versions $versions",
    async ({ specifier, versions, path }) => {
      serve([cdnBody(`${npm}/${path}`, answer)]);
      const result = await buildCdnCase(`export { actual } from "${specifier}";`, {
        ...jsdelivr,
        versions,
      });
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [`${npm}/${path}`]);
    },
  );

  it.each([
    { specifier: "pkg", requested: "latest", exact: "1.2.3" },
    { specifier: "pkg@next", requested: "next", exact: "2.0.0-beta.3" },
    { specifier: "pkg@^1.0.0", requested: "^1.0.0", exact: "1.2.3" },
    { specifier: "pkg@10", requested: "10", exact: "10.26.9" },
  ])(
    "uses the manifest version $exact in the module ID for $specifier",
    async ({ specifier, requested, exact }) => {
      serve([
        // The entry fields must not change the request: jsDelivr chooses the entry.
        cdnManifest(`${npm}/pkg@${requested}/package.json`, {
          name: "pkg",
          version: exact,
          module: "./dist/module.js",
          exports: { ".": "./dist/exports.js" },
        }),
        cdnBody(`${npm}/pkg@${exact}/+esm`, answer),
      ]);
      const result = await buildCdnCase(`export { actual } from "${specifier}";`, jsdelivr);
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [`${npm}/pkg@${exact}/+esm`]);
    },
  );

  it.each([
    { outcome: "responds 404", response: () => new HttpResponse(null, { status: 404 }) },
    { outcome: "responds 500", response: () => new HttpResponse(null, { status: 500 }) },
    { outcome: "has no version", response: () => HttpResponse.json({ name: "pkg" }) },
  ])("keeps the requested version and warns when the manifest $outcome", async ({ response }) => {
    serve([
      { url: `${npm}/pkg@next/package.json`, response },
      cdnBody(`${npm}/pkg@next/+esm`, answer),
    ]);
    const result = await buildCdnCaseWithWarnings('export { actual } from "pkg@next";', jsdelivr);
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [`${npm}/pkg@next/+esm`]);
    // Without the exact version, a library's import of pkg could become a second copy.
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining("Could not read the exact version of pkg@next from jsDelivr"),
    ]);
  });

  it("requests the manifest once for several subpaths and does not check them against its exports", async () => {
    serve([
      cdnManifest(`${npm}/pkg@latest/package.json`, {
        name: "pkg",
        version: "1.2.3",
        exports: { ".": "./index.js" },
      }),
      cdnBody(`${npm}/pkg@1.2.3/+esm`, "export const root = 30;"),
      cdnBody(`${npm}/pkg@1.2.3/hooks/+esm`, "export const hooks = 10;"),
      cdnBody(`${npm}/pkg@1.2.3/dist/file.js/+esm`, "export const file = 2;"),
    ]);
    const result = await buildCdnCase(
      `import { root } from "pkg";
       import { hooks } from "pkg/hooks";
       import { file } from "pkg/dist/file.js";
       export const actual = root + hooks + file;`,
      jsdelivr,
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [
      `${npm}/pkg@1.2.3/+esm`,
      `${npm}/pkg@1.2.3/hooks/+esm`,
      `${npm}/pkg@1.2.3/dist/file.js/+esm`,
    ]);
  });

  it("fails the build with the URL and status when jsDelivr answers 404 for a subpath", async () => {
    const url = `${npm}/pkg@1.2.3/missing/+esm`;
    serve([{ url, response: () => new HttpResponse(null, { status: 404 }) }]);
    const failed = buildCdnCase('import "pkg@1.2.3/missing";', jsdelivr);
    await expect(failed).rejects.toThrow(url);
    await expect(failed).rejects.toThrow("404");
  });

  it.each([
    "/npm/dep@2.0.0/+esm",
    "/npm/dep@2.0.0/dist/file.js/+esm",
    // A moving version inside a response is not resolved through the manifest either.
    "/npm/dep@2/+esm",
  ])("uses the import %s inside a transformed response as written", async (specifier) => {
    const parent = `${npm}/pkg@1.2.3/+esm`;
    const dependency = `https://cdn.jsdelivr.net${specifier}`;
    serve([cdnBody(parent, `export { actual } from "${specifier}";`), cdnBody(dependency, answer)]);
    const result = await buildCdnCase('export { actual } from "pkg@1.2.3";', jsdelivr);
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [parent, dependency]);
  });

  it("uses the transformed package URL for a dynamic import", async () => {
    const url = `${npm}/pkg@1.2.3/+esm`;
    serve([cdnBody(url, answer)]);
    const result = await buildCdnCase(
      'export const actual = import("pkg@1.2.3").then((module) => module.actual);',
      { ...jsdelivr, useJsdelivrEsm: true },
    );
    await expect(readBundleValue(result)).resolves.toBe(42);
    expectCdnInputs(result, [url]);
  });

  const preactVersion = "10.26.9";
  const preactCore = `${npm}/preact@${preactVersion}/+esm`;
  const preactHooks = `${npm}/preact@${preactVersion}/hooks/+esm`;
  const pinnedPreact = { ...jsdelivr, versions: { preact: preactVersion } };
  const latestPreactManifest = cdnManifest(`${npm}/preact@latest/package.json`, {
    name: "preact",
    version: preactVersion,
  });

  it.each([
    { variant: "pinned", options: pinnedPreact, manifests: [], platform: "browser" },
    {
      variant: "unpinned",
      options: jsdelivr,
      manifests: [latestPreactManifest],
      platform: "browser",
    },
    { variant: "pinned Node platform", options: pinnedPreact, manifests: [], platform: "node" },
  ] as const)(
    "shares one Preact core between $variant preact and preact/hooks imports",
    async ({ options, manifests, platform }) => {
      serve([
        ...manifests,
        // The core owns the state, so a second copy of it would leave render() without the hook.
        cdnBody(
          preactCore,
          `export const options = {};
           export function render() { return options.beforeRender?.(); }`,
        ),
        cdnBody(
          preactHooks,
          `import { options } from "/npm/preact@${preactVersion}/+esm";
           export function installHook(hook) { options.beforeRender = hook; }`,
        ),
      ]);
      const result = await buildCdnCase(
        `import { render } from "preact";
         import { installHook } from "preact/hooks";
         installHook(() => 42);
         export const actual = render();`,
        options,
        { platform },
      );
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [preactCore, preactHooks]);
    },
  );

  it("warns once when jsDelivr answers 200 with a failed-build stub, and still bundles it", async () => {
    const url = `${npm}/pkg@1.2.3/+esm`;
    const reason = 'the file imports an unsupported Node.js built-in module "async_hooks"';
    const failure = `Failed to bundle using Rollup v4.68.6 and esbuild v0.28.2: ${reason}.`;
    const advice =
      "If you believe this to be an issue with jsDelivr, and not with the package itself, please open an issue at https://github.com/jsdelivr/jsdelivr";
    serve([
      cdnBody(
        url,
        `/**\n * ${failure}\n * ${advice}\n */\nthrow new Error('${failure} ${advice}');`,
      ),
    ]);
    // buildCdnCase rejects every warning, so this test calls esbuild with the same options.
    const result = await build({
      stdin: { contents: 'import "pkg@1.2.3";' },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      metafile: true,
      write: false,
      plugins: [CDNImports(jsdelivr)],
    });
    expect(result.warnings).toHaveLength(1);
    const warning = result.warnings[0]?.text ?? "";
    expect(warning).toContain("jsDelivr could not build");
    expect(warning).toContain(url);
    expect(warning).toContain('unsupported Node.js built-in module "async_hooks"');
    expect(result.outputFiles[0]?.text).toContain("throw new Error('Failed to bundle");
    expectCdnInputs(result, [url]);
  });

  it.each([
    { mode: "transformed jsDelivr", options: jsdelivr },
    { mode: "raw jsDelivr", options: { ...jsdelivr, useJsdelivrEsm: false } },
    { mode: "default esm.sh", options: {} },
  ] satisfies { mode: string; options: Options }[])(
    "loads explicit jsDelivr URLs exactly as written in $mode mode",
    async ({ options }) => {
      const rawFile = `${npm}/pkg@1.2.3/dist/file.js`;
      const transformedFile = `${npm}/pkg@1.2.3/dist/file.js/+esm`;
      const transformedRoot = `${npm}/pkg@1.2.3/+esm`;
      serve([
        cdnBody(rawFile, 'export default "raw file";'),
        cdnBody(transformedFile, 'export default "transformed file";'),
        cdnBody(transformedRoot, 'export default "transformed root";'),
      ]);
      const result = await buildCdnCase(
        `import rawFile from "${rawFile}";
         import transformedFile from "${transformedFile}";
         import transformedRoot from "${transformedRoot}";
         export const actual = [rawFile, transformedFile, transformedRoot].join(", ");`,
        options,
      );
      expect(readBundleValue(result)).toBe("raw file, transformed file, transformed root");
      expectCdnInputs(result, [rawFile, transformedFile, transformedRoot]);
    },
  );

  it("still reads package.json and requests no /+esm URL when useJsdelivrEsm is false", async () => {
    serve([
      cdnManifest(`${npm}/pkg@1.2.3/package.json`, {
        name: "pkg",
        version: "1.2.3",
        module: "./dist/entry.js",
      }),
      cdnBody(`${npm}/pkg@1.2.3/dist/entry.js`, answer),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "pkg";',
      { ...jsdelivr, useJsdelivrEsm: false, versions: { pkg: "1.2.3" } },
      { platform: "browser" },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [`${npm}/pkg@1.2.3/dist/entry.js`]);
  });
});

describe("esm.sh provider-built imports", () => {
  const esm = "https://esm.sh";

  it.each([
    // Empty options select esm.sh, the default provider.
    { specifier: "pkg", options: {}, path: "pkg@latest" },
    { specifier: "pkg/hooks", options: { cdn: "esm" }, path: "pkg@latest/hooks" },
    { specifier: "pkg@1.2.3", options: { cdn: "esm" }, path: "pkg@1.2.3" },
    { specifier: "pkg@next", options: {}, path: "pkg@next" },
    { specifier: "pkg@10/dist/file.js", options: { cdn: "esm" }, path: "pkg@10/dist/file.js" },
    {
      specifier: "@fixture/pkg/hooks",
      options: { cdn: "esm", versions: { "@fixture/pkg": "1.2.3" } },
      path: "@fixture/pkg@1.2.3/hooks",
    },
  ] satisfies { specifier: string; options: Options; path: string }[])(
    "requests only $path for $specifier",
    async ({ specifier, options, path }) => {
      serve([cdnBody(`${esm}/${path}`, answer)]);
      const result = await buildCdnCase(`export { actual } from "${specifier}";`, options);
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [`${esm}/${path}`]);
    },
  );

  it("uses the package URL for require() without probing for CommonJS files", async () => {
    const url = `${esm}/pkg@1.2.3/feature`;
    serve([cdnBody(url, answer)]);
    const result = await buildCdnCase(
      'export const actual = require("pkg@1.2.3/feature").actual;',
      { cdn: "esm" },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [url]);
  });

  it("gives import and require() of one package the same module", async () => {
    const url = `${esm}/pkg@1.2.3`;
    serve([cdnBody(url, "export const state = { count: 0 };")]);
    const result = await buildCdnCase(
      `import { state } from "pkg";
       require("pkg").state.count += 42;
       export const actual = state.count;`,
      { versions: { pkg: "1.2.3" } },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [url]);
  });

  it("shares esm.sh build paths between an app import of preact/hooks and a library that imports them", async () => {
    const preact = `${esm}/preact@10.26.9`;
    const coreBuild = "/preact@10.26.9/es2022/preact.mjs";
    const hooksBuild = "/preact@10.26.9/es2022/hooks.mjs";
    const library = `${esm}/library@1.0.0`;
    serve([
      cdnBody(preact, `export * from "${coreBuild}";`),
      cdnBody(`${preact}/hooks`, `import "${coreBuild}"; export * from "${hooksBuild}";`),
      cdnBody(
        esm + coreBuild,
        `export const options = {};
         export function render() { return options.beforeRender?.(); }`,
      ),
      cdnBody(
        esm + hooksBuild,
        `import { options } from "${coreBuild}";
         export const installed = [];
         export function installHook(hook) {
           installed.push(hook);
           options.beforeRender = hook;
         }`,
      ),
      cdnBody(
        library,
        `import { installHook } from "${hooksBuild}";
         export function setup() { installHook(() => 42); }`,
      ),
    ]);
    const result = await buildCdnCase(
      `import { render } from "preact";
       import { installed } from "preact/hooks";
       import { setup } from "library";
       setup();
       export const actual = [installed.length, render()].join(":");`,
      { versions: { preact: "10.26.9", library: "1.0.0" } },
    );
    // One hooks module records the library's hook; one core module runs it.
    expect(readBundleValue(result)).toBe("1:42");
    expectCdnInputs(result, [
      preact,
      `${preact}/hooks`,
      esm + coreBuild,
      esm + hooksBuild,
      library,
    ]);
  });
});
