import type { BuildResult } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else (a manifest, a probe) fails the test.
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
    {
      outcome: "responds 404",
      attempts: 1,
      response: () => new HttpResponse(null, { status: 404 }),
    },
    {
      // A 500 can be transient, so the request is tried three times before the plugin gives up.
      outcome: "responds 500 three times",
      attempts: 3,
      response: () => new HttpResponse(null, { status: 500 }),
    },
    { outcome: "has no version", attempts: 1, response: () => HttpResponse.json({ name: "pkg" }) },
  ])("keeps the requested version and warns when the manifest $outcome", async (manifestCase) => {
    const { attempts, response } = manifestCase;
    const manifestRoute = { url: `${npm}/pkg@next/package.json`, response };
    serve([
      ...Array.from({ length: attempts }, () => manifestRoute),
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

  // In `auto` mode published files replace a build that fails: cdn-build-fallback.test.ts.
  it('fails the build with the URL and status when jsDelivr answers 404 for a subpath with mode: "cdn-build"', async () => {
    const url = `${npm}/pkg@1.2.3/missing/+esm`;
    serve([{ url, response: () => new HttpResponse(null, { status: 404 }) }]);
    const failed = buildCdnCase('import "pkg@1.2.3/missing";', {
      ...jsdelivr,
      mode: "cdn-build",
    });
    await expect(failed).rejects.toThrow(url);
    await expect(failed).rejects.toThrow("404");
  });

  it.each(["/npm/dep@2.0.0/+esm", "/npm/dep@2.0.0/dist/file.js/+esm"])(
    "uses the import %s inside a transformed response as written",
    async (specifier) => {
      const parent = `${npm}/pkg@1.2.3/+esm`;
      const dependency = `https://cdn.jsdelivr.net${specifier}`;
      serve([
        cdnBody(parent, `export { actual } from "${specifier}";`),
        cdnBody(dependency, answer),
      ]);
      const result = await buildCdnCase('export { actual } from "pkg@1.2.3";', jsdelivr);
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [parent, dependency]);
    },
  );

  it("resolves a moving version inside a transformed response like the app's own import of it", async () => {
    // Version 3: a URL that a build names is requested like a bare import of that package, so
    // dep@2 is pinned to the manifest's exact version. Version 2 used the URL as written.
    const parent = `${npm}/pkg@1.2.3/+esm`;
    const dependency = `${npm}/dep@2.3.4/+esm`;
    serve([
      cdnBody(parent, 'export { actual } from "/npm/dep@2/+esm";'),
      cdnManifest(`${npm}/dep@2/package.json`, { name: "dep", version: "2.3.4" }),
      cdnBody(dependency, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "pkg@1.2.3";', jsdelivr);
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [parent, dependency]);
  });

  it("uses the transformed package URL for a dynamic import", async () => {
    const url = `${npm}/pkg@1.2.3/+esm`;
    serve([cdnBody(url, answer)]);
    const result = await buildCdnCase(
      'export const actual = import("pkg@1.2.3").then((module) => module.actual);',
      { ...jsdelivr, mode: "cdn-build" },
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
    {
      // jsDelivr's auto mode selects published files for a Node build, so this asks for the build.
      variant: "pinned Node platform with mode cdn-build",
      options: { ...pinnedPreact, mode: "cdn-build" },
      manifests: [],
      platform: "node",
    },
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

  // In `auto` mode published files replace the stub: cdn-build-fallback.test.ts.
  it('warns once when jsDelivr answers 200 with a failed-build stub, and still bundles it with mode: "cdn-build"', async () => {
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
      plugins: [CDNImports({ ...jsdelivr, mode: "cdn-build" })],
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
    { mode: "published jsDelivr", options: { ...jsdelivr, mode: "published" } },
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

  it('still reads package.json and requests no /+esm URL with mode: "published"', async () => {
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
      { ...jsdelivr, mode: "published", versions: { pkg: "1.2.3" } },
      { platform: "browser" },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [`${npm}/pkg@1.2.3/dist/entry.js`]);
  });
});

describe("esm.sh provider-built imports", () => {
  const esm = "https://esm.sh";
  const es2022 = "?target=es2022";

  it.each([
    // Empty options select esm.sh, the default provider.
    { specifier: "pkg@1.2.3", options: {}, path: "pkg@1.2.3" },
    { specifier: "pkg@1.2.3/hooks", options: { cdn: "esm" }, path: "pkg@1.2.3/hooks" },
    {
      specifier: "@fixture/pkg/hooks",
      options: { cdn: "esm", versions: { "@fixture/pkg": "1.2.3" } },
      path: "@fixture/pkg@1.2.3/hooks",
    },
  ] satisfies { specifier: string; options: Options; path: string }[])(
    "requests only $path for $specifier, with the default target",
    async ({ specifier, options, path }) => {
      // Without a target esm.sh selects the build from the User-Agent header, so the plugin
      // always names one: es2022 for a browser build.
      serve([cdnBody(`${esm}/${path}${es2022}`, answer)]);
      const result = await buildCdnCase(`export { actual } from "${specifier}";`, options);
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [`${esm}/${path}${es2022}`]);
    },
  );

  it.each([
    { specifier: "pkg", options: {}, requested: "latest", path: "pkg@1.2.3" },
    {
      specifier: "pkg/hooks",
      options: { cdn: "esm" },
      requested: "latest",
      path: "pkg@1.2.3/hooks",
    },
    { specifier: "pkg@next", options: {}, requested: "next", path: "pkg@2.0.0-beta.3" },
    {
      specifier: "pkg@10/dist/file.js",
      options: { cdn: "esm" },
      requested: "10",
      path: "pkg@10.26.9/dist/file.js",
    },
  ] satisfies { specifier: string; options: Options; requested: string; path: string }[])(
    "reads the manifest of pkg@$requested and requests only $path for $specifier",
    async ({ specifier, options, requested, path }) => {
      // An esm.sh package URL may name a tag or range, but a library's build can name the same
      // package by exact version. The exact version in every module ID keeps them one module.
      const exact = /^pkg@([^/]+)/u.exec(path)?.[1];
      serve([
        // The entry fields must not change the request: esm.sh chooses the entry.
        cdnManifest(`${esm}/pkg@${requested}/package.json`, {
          name: "pkg",
          version: exact,
          module: "./dist/module.js",
          exports: { ".": "./dist/exports.js" },
        }),
        cdnBody(`${esm}/${path}${es2022}`, answer),
      ]);
      const result = await buildCdnCase(`export { actual } from "${specifier}";`, options);
      expect(readBundleValue(result)).toBe(42);
      expectCdnInputs(result, [`${esm}/${path}${es2022}`]);
    },
  );

  // Auto mode selects published files for a Node build, so these cases ask for the build.
  it.each([
    { name: "esbuild's Node platform", build: undefined, platform: "node", query: "?target=node" },
    {
      name: "build.target over the Node platform",
      build: { target: "es2020" },
      platform: "node",
      query: "?target=es2020",
    },
    {
      name: "build.target in upper case",
      build: { target: "ESNext" },
      platform: "browser",
      query: "?target=esnext",
    },
  ] as const)("names the target from $name", async ({ build, platform, query }) => {
    const url = `${esm}/pkg@1.2.3${query}`;
    serve([cdnBody(url, answer)]);
    const result = await buildCdnCase(
      'export { actual } from "pkg@1.2.3";',
      { cdn: "esm", mode: "cdn-build", build },
      { platform },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [url]);
  });

  const publishedPkg = (body: string) => [
    cdnManifest(`${esm}/pkg@1.2.3/package.json`, {
      name: "pkg",
      version: "1.2.3",
      main: "./index.js",
    }),
    cdnBody(`${esm}/pkg@1.2.3/index.js?raw=true`, body),
  ];

  // A build is an ES module. require() of it gives a namespace object with the CommonJS value
  // under `default`, so `require("minimist")(…)` fails with "minimist is not a function". The
  // pin makes the package shared, so its require() gets a CommonJS view of the build, which
  // hands on that default. The stub and the build file have the shape that esm.sh serves.
  it.each(["auto", "cdn-build"] as const)(
    "gives require() of a shared package a view of the build in mode %s, so the value is the function itself",
    async (mode) => {
      const built = `${esm}/pkg@1.2.3${es2022}`;
      const buildFile = "/pkg@1.2.3/es2022/pkg.mjs";
      serve([
        cdnBody(built, `export * from "${buildFile}"; export { default } from "${buildFile}";`),
        cdnBody(esm + buildFile, "function answer() { return 42; } export { answer as default };"),
      ]);
      const result = await buildCdnCase(
        `const pkg = require("pkg");
         export const actual = [typeof pkg, pkg()];`,
        { cdn: "esm", mode, versions: { pkg: "1.2.3" } },
      );
      expect(readBundleValue(result)).toEqual(["function", 42]);
      expectCdnInputs(result, [built, esm + buildFile]);
    },
  );

  it("gives import and require() of one shared package one module, the build", async () => {
    // The app imports the package, so it is shared: the require() reads the build through a
    // CommonJS view, and both statements see one state. Published files would be a second copy.
    const built = `${esm}/pkg@1.2.3${es2022}`;
    serve([cdnBody(built, "export const state = { count: 0 };")]);
    const result = await buildCdnCase(
      `import { state } from "pkg";
       require("pkg").state.count += 42;
       export const actual = state.count;`,
      { versions: { pkg: "1.2.3" } },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [built]);
  });

  it('gives import and require() of one package the same module with mode: "published"', async () => {
    serve(publishedPkg("exports.state = { count: 0 };"));
    const result = await buildCdnCase(
      `import { state } from "pkg";
       require("pkg").state.count += 42;
       export const actual = state.count;`,
      { mode: "published", versions: { pkg: "1.2.3" } },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [`${esm}/pkg@1.2.3/index.js?raw=true`]);
  });

  it("shares esm.sh build paths between an app import of preact/hooks and a library that imports them", async () => {
    const preact = `${esm}/preact@10.26.9${es2022}`;
    const preactHooks = `${esm}/preact@10.26.9/hooks${es2022}`;
    const coreBuild = "/preact@10.26.9/es2022/preact.mjs";
    const hooksBuild = "/preact@10.26.9/es2022/hooks.mjs";
    const library = `${esm}/library@1.0.0${es2022}`;
    serve([
      cdnBody(preact, `export * from "${coreBuild}";`),
      cdnBody(preactHooks, `import "${coreBuild}"; export * from "${hooksBuild}";`),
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
    expectCdnInputs(result, [preact, preactHooks, esm + coreBuild, esm + hooksBuild, library]);
  });
});
