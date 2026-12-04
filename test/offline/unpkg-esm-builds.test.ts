import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { CdnBuildOptions, Options } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// esm.unpkg.com builds a package into one module. A build imports other packages by absolute
// URL and exact version: https://esm.unpkg.com/preact@10.26.9. It caches a build by its path
// and ignores the options of later requests, so a cached build may lack this request's query.
const serve = useCdnHttp();
const esm = "https://esm.unpkg.com";
const unpkg = "https://unpkg.com";

function unpkgEsm(build: true | CdnBuildOptions, versions: Record<string, string>): Options {
  return { versions, cdn: "unpkg", mode: "cdn-build", build: build === true ? undefined : build };
}

function cdnInputs(result: Awaited<ReturnType<typeof buildCdnCase>>) {
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith("cdn-imports:"))
    .map((input) => input.slice("cdn-imports:".length))
    .sort();
}

function valueOf(result: Awaited<ReturnType<typeof buildCdnCase>>) {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

// The app and the hooks build must read one mutable object, as Preact's `options` is.
const core = "export const options = {}; export const render = () => options.hook?.();";
const hooks = (coreUrl: string) =>
  `import { options } from "${coreUrl}"; export const install = (hook) => { options.hook = hook; };`;
const appSource = `
  import { render } from "preact";
  import { install } from "preact/hooks";
  install(() => 42);
  export const actual = render();
`;

describe("one module for a package that the app and an esm.unpkg.com build both import", () => {
  it("shares the core with an exact pin", async () => {
    serve([
      cdnBody(`${esm}/preact@10.26.9`, core),
      cdnBody(`${esm}/preact@10.26.9/hooks`, hooks(`${esm}/preact@10.26.9`)),
    ]);
    const result = await buildCdnCase(appSource, unpkgEsm(true, { preact: "10.26.9" }));
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${esm}/preact@10.26.9`, `${esm}/preact@10.26.9/hooks`]);
  });

  const floatingVersions: Array<{
    name: string;
    versions: Record<string, string>;
    requested: string;
  }> = [
    { name: "no version", versions: {}, requested: "latest" },
    { name: "a range pin", versions: { preact: "~10.26.0" }, requested: "~10.26.0" },
  ];
  it.each(floatingVersions)(
    "resolves $name to the exact version that builds import",
    async ({ versions, requested }) => {
      serve([
        cdnManifest(new URL(`${unpkg}/preact@${requested}/package.json`).href, {
          name: "preact",
          version: "10.26.10",
        }),
        cdnBody(`${esm}/preact@10.26.10`, core),
        cdnBody(`${esm}/preact@10.26.10/hooks`, hooks(`${esm}/preact@10.26.10`)),
      ]);
      const result = await buildCdnCase(appSource, unpkgEsm(true, versions));
      expect(valueOf(result)).toBe(42);
      expect(cdnInputs(result)).toEqual([`${esm}/preact@10.26.10`, `${esm}/preact@10.26.10/hooks`]);
    },
  );

  it.each<{ option: CdnBuildOptions; query: string }>([
    { option: { target: "es2020" }, query: "?target=es2020" },
    { option: { target: "node" }, query: "?target=node" },
    { option: { dev: true }, query: "?dev=" },
  ])(
    "requests the core with $query although the cached hooks build lacks it",
    async ({ option, query }) => {
      serve([
        cdnBody(`${esm}/preact@10.26.9${query}`, core),
        cdnBody(`${esm}/preact@10.26.9/hooks${query}`, hooks(`${esm}/preact@10.26.9`)),
      ]);
      const result = await buildCdnCase(appSource, unpkgEsm(option, { preact: "10.26.9" }));
      expect(valueOf(result)).toBe(42);
      expect(cdnInputs(result)).toHaveLength(2);
    },
  );

  it("requests the core with the conditions option although the cached hooks build lacks it", async () => {
    serve([
      cdnBody(`${esm}/preact@10.26.9?conditions=browser`, core),
      cdnBody(`${esm}/preact@10.26.9/hooks?conditions=browser`, hooks(`${esm}/preact@10.26.9`)),
    ]);
    const result = await buildCdnCase(
      appSource,
      unpkgEsm({ conditions: ["browser"] }, { preact: "10.26.9" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("matches a URL that keeps the deps option", async () => {
    const query = "?deps=preact%4010.26.9";
    serve([
      cdnBody(`${esm}/preact@10.26.9${query}`, core),
      cdnBody(`${esm}/preact@10.26.9/hooks${query}`, hooks(`${esm}/preact@10.26.9${query}`)),
    ]);
    const result = await buildCdnCase(
      appSource,
      unpkgEsm({ deps: ["preact@10.26.9"] }, { preact: "10.26.9" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("keeps the tag and warns when the manifest cannot be read", async () => {
    const notFound = () => new HttpResponse(null, { status: 404 });
    serve([
      { url: `${unpkg}/preact@latest/package.json`, response: notFound },
      cdnBody(`${esm}/preact@latest`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCaseWithWarnings(
      'export { actual } from "preact";',
      unpkgEsm(true, {}),
    );
    expect(valueOf(result)).toBe(42);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining("Could not read the exact version of preact@latest from UNPKG"),
    ]);
  });
});

describe("require() while the mode asks for an esm.unpkg.com build", () => {
  it("gets a CommonJS view of the build for a shared package, so the value is the function itself", async () => {
    // A build is an ES module: require() of it gives a namespace, not the function. The app's
    // file requires the package, so it is shared, and the view hands on the build's default.
    serve([cdnBody(`${esm}/pkg@1.0.0`, "export default function answer() { return 42; }")]);
    const result = await buildCdnCase(
      `const pkg = require("pkg");
       export const actual = [typeof pkg, pkg()];`,
      unpkgEsm(true, { pkg: "1.0.0" }),
    );
    expect(valueOf(result)).toEqual(["function", 42]);
    expect(cdnInputs(result)).toEqual([`${esm}/pkg@1.0.0`]);
  });

  it("loads the published files from unpkg.com for a package that is not shared", async () => {
    // The published file of "lib" requires "pkg". No file of the app imports "pkg", and it has
    // no pin and no peer declaration, so a second copy of it would do no harm.
    serve([
      cdnManifest(`${unpkg}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
        dependencies: { pkg: "1.0.0" },
      }),
      cdnBody(`${unpkg}/lib@1.0.0/index.js`, 'module.exports = require("pkg");'),
      cdnManifest(`${unpkg}/pkg@1.0.0/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(`${unpkg}/pkg@1.0.0/index.js`, "module.exports = function answer() { return 42; };"),
    ]);
    const result = await buildCdnCase(
      `const pkg = require("lib");
       export const actual = [typeof pkg, pkg()];`,
      { ...unpkgEsm(true, { lib: "1.0.0" }), packages: { lib: { mode: "published" } } },
    );
    expect(valueOf(result)).toEqual(["function", 42]);
    expect(cdnInputs(result)).toEqual([
      `${unpkg}/lib@1.0.0/index.js`,
      `${unpkg}/pkg@1.0.0/index.js`,
    ]);
  });

  it("still requests the build for an import in the same bundle", async () => {
    serve([
      cdnBody(`${esm}/dep@2.0.0`, "export const actual = 42;"),
      cdnBody(`${esm}/pkg@1.0.0`, "var identity = (value) => value; export default identity;"),
    ]);
    const result = await buildCdnCase(
      `import { actual as value } from "dep";
       export const actual = require("pkg")(value);`,
      unpkgEsm(true, { pkg: "1.0.0", dep: "2.0.0" }),
    );
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${esm}/dep@2.0.0`, `${esm}/pkg@1.0.0`]);
  });
});

describe("a versions pin on an absolute URL in an esm.unpkg.com build", () => {
  const lib = (reactUrl: string) => `export { actual } from "${reactUrl}";`;

  it("replaces the version that the build resolved for a peer range", async () => {
    serve([
      cdnBody(`${esm}/lib@1.0.0`, lib(`${esm}/react@19.3.1`)),
      cdnBody(`${esm}/react@19.1.0`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm(true, { lib: "1.0.0", react: "19.1.0" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("replaces the version of a subpath and of a scoped package", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0`,
        `import { a } from "${esm}/react@19.3.1/jsx-runtime";
         import { b } from "${esm}/@scope/core@2.9.0";
         export const actual = a + b;`,
      ),
      cdnBody(`${esm}/react@19.1.0/jsx-runtime`, "export const a = 40;"),
      cdnBody(`${esm}/@scope/core@2.1.0`, "export const b = 2;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm(true, { lib: "1.0.0", react: "19.1.0", "@scope/core": "2.1.0" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("leaves another major version as written and warns", async () => {
    serve([
      cdnBody(`${esm}/lib@1.0.0`, lib(`${esm}/react@18.3.1`)),
      cdnBody(`${esm}/react@18.3.1`, "export const actual = 42;"),
      // The plugin asks what the library declares. Its range excludes the pinned version.
      cdnManifest("https://unpkg.com/lib@1.0.0/package.json", {
        name: "lib",
        version: "1.0.0",
        peerDependencies: { react: "^18.0.0" },
      }),
    ]);
    const result = await buildCdnCaseWithWarnings(
      'export { actual } from "lib";',
      unpkgEsm(true, { lib: "1.0.0", react: "19.1.0" }),
    );
    expect(valueOf(result)).toBe(42);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining('"versions" pins react to 19.1.0, but a module built by the CDN'),
    ]);
  });

  it("requests a dependency at the version that the deps option names", async () => {
    const query = "?deps=react%4019.1.0";
    serve([
      // The cached build of lib was made without `deps` and names the newest React.
      cdnBody(`${esm}/lib@1.0.0${query}`, lib(`${esm}/react@19.3.1`)),
      cdnBody(`${esm}/react@19.1.0${query}`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm({ deps: ["react@19.1.0"] }, { lib: "1.0.0" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("keeps a package external that the external option and esbuild both list", async () => {
    serve([
      // The cached build of lib was made without `external` and imports React by URL.
      cdnBody(`${esm}/lib@1.0.0?external=react`, lib(`${esm}/react@19.3.1/jsx-runtime`)),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm({ external: ["react"] }, { lib: "1.0.0" }),
      { format: "esm", external: ["react"] },
    );
    const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
      (output) => output.imports,
    );
    expect(imports).toEqual([
      { path: "react/jsx-runtime", kind: "import-statement", external: true },
    ]);
  });

  it("leaves the URL of a package without a pin as written", async () => {
    serve([
      cdnBody(`${esm}/lib@1.0.0`, lib(`${esm}/@jspm/core@2.1.0/nodelibs/process`)),
      cdnBody(`${esm}/@jspm/core@2.1.0/nodelibs/process`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm(true, { lib: "1.0.0" }),
    );
    expect(valueOf(result)).toBe(42);
  });
});

describe("absolute URLs that are not package imports of a build", () => {
  it("loads an esm.unpkg.com URL in the user's files as written", async () => {
    const url = `${esm}/react@19.3.1`;
    serve([cdnBody(url, "export const actual = 42;")]);
    const result = await buildCdnCase(
      `export { actual } from "${url}";`,
      unpkgEsm({ target: "es2020" }, { react: "19.1.0" }),
    );
    expect(cdnInputs(result)).toEqual([url]);
  });

  it("loads an absolute URL inside a published file as written", async () => {
    const entry = `${unpkg}/fixture@1.0.0/entry.mjs`;
    const other = `${esm}/react@19.3.1`;
    serve([
      cdnBody(entry, `export { actual } from "${other}";`),
      cdnBody(other, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(`export { actual } from "${entry}";`, {
      cdn: "unpkg",
      versions: { react: "19.1.0" },
    });
    expect(cdnInputs(result)).toEqual([other, entry]);
  });

  it("uses a root-relative path of a build as written", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?target=es2020`,
        'export { actual } from "/lib@1.0.0/chunk.mjs?v=1";',
      ),
      cdnBody(`${esm}/lib@1.0.0/chunk.mjs?v=1`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm({ target: "es2020" }, { lib: "1.0.0" }),
    );
    expect(valueOf(result)).toBe(42);
  });

  it("keeps a URL that esbuild lists as external", async () => {
    const react = `${esm}/react@19.3.1`;
    serve([cdnBody(`${esm}/lib@1.0.0`, `export { actual } from "${react}";`)]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      unpkgEsm(true, { lib: "1.0.0", react: "19.1.0" }),
      { format: "esm", external: [react] },
    );
    const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
      (output) => output.imports,
    );
    expect(imports).toEqual([{ path: react, kind: "import-statement", external: true }]);
  });
});
