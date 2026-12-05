import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BuildOptions } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import {
  buildCdnCase,
  readCdnCaseValue,
  cdnModuleIds,
  buildCdnCaseWithWarnings,
  expectCdnModuleIds,
} from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();

const npm = "https://cdn.jsdelivr.net/npm";

const esm = "https://esm.sh";

// The app and the library must read one mutable object, as React's hook dispatcher is.
const core = "export const state = { value: 0 };";

const appSource = `
  import { state } from "react";
  import { bump } from "lib";
  bump();
  export const actual = state.value;
`;

describe("a versions pin on a package URL that a provider's build names", () => {
  it("replaces the exact version that jsDelivr's build of a library imports", async () => {
    serve([
      cdnBody(
        `${npm}/lib@1.0.0/+esm`,
        'import { state } from "/npm/react@19.0.0/+esm"; export const bump = () => { state.value = 42; };',
      ),
      cdnBody(`${npm}/react@19.1.0/+esm`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "jsdelivr",
      versions: { lib: "1.0.0", react: "19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.0/+esm`]);
  });

  it("replaces the peer range that esm.sh's build of a library imports", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?target=es2022`,
        'import { state } from "/react@>=18.0.0?target=es2022"; export const bump = () => { state.value = 42; };',
      ),
      // Version 3 requests React by its own plan, and every esm.sh URL names its target. So the
      // app and the library name one package URL. Version 2 requested the app's React without a
      // query and the library's with ?target=es2022: two stubs for one build.
      cdnBody(
        `${esm}/react@19.1.0?target=es2022`,
        'export * from "/react@19.1.0/es2022/react.mjs";',
      ),
      cdnBody(`${esm}/react@19.1.0/es2022/react.mjs`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "esm",
      versions: { lib: "1.0.0", react: "19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([
      `${esm}/lib@1.0.0?target=es2022`,
      `${esm}/react@19.1.0/es2022/react.mjs`,
      `${esm}/react@19.1.0?target=es2022`,
    ]);
  });

  it.each([
    {
      name: "a subpath",
      emitted: "/npm/react@19.0.0/jsx-runtime/+esm",
      requested: "/react@19.1.0/jsx-runtime/+esm",
    },
    {
      name: "a scoped package",
      emitted: "/npm/@scope/react@19.0.0/+esm",
      requested: "/@scope/react@19.1.0/+esm",
    },
    {
      name: "an encoded range",
      emitted: "/npm/react@%5E19.0.0/+esm",
      requested: "/react@19.1.0/+esm",
    },
  ])("replaces the version of $name on jsDelivr", async ({ emitted, requested }) => {
    serve([
      cdnBody(`${npm}/lib@1.0.0/+esm`, `export { actual } from "${emitted}";`),
      cdnBody(`${npm}${requested}`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', {
      cdn: "jsdelivr",
      versions: { lib: "1.0.0", react: "19.1.0", "@scope/react": "19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it.each([
    { name: "another package", provider: "jsdelivr", emitted: "/npm/preact@10.0.0/+esm" },
    {
      name: "a published file, which is not a build",
      provider: "jsdelivr",
      emitted: "/npm/react@19.0.0/index.js",
    },
    { name: "esm.sh build output", provider: "esm", emitted: "/react@19.0.0/es2022/react.mjs" },
    {
      name: "esm.sh build output with a dependency key",
      provider: "esm",
      emitted: "/react@19.0.0/X-ZHJlYWN0/es2022/react.mjs",
    },
  ] as const)("leaves $name as written", async ({ provider, emitted }) => {
    const base = provider === "jsdelivr" ? npm : esm;
    const libUrl =
      provider === "jsdelivr" ? `${npm}/lib@1.0.0/+esm` : `${esm}/lib@1.0.0?target=es2022`;
    serve([
      cdnBody(libUrl, `export { actual } from "${emitted}";`),
      cdnBody(new URL(emitted, base).href, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', {
      cdn: provider,
      versions: { lib: "1.0.0", react: "19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("replaces a range that starts above the pin on the same major line", async () => {
    // A library that asks for react@^19.2.0 still has to share the app's React 19.1.0.
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?target=es2022`,
        'export { actual } from "/react@^19.2.0?target=es2022";',
      ),
      cdnBody(`${esm}/react@19.1.0?target=es2022`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', {
      cdn: "esm",
      versions: { lib: "1.0.0", react: "19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("resolves a range pin on jsDelivr before it compares it with an exact version", async () => {
    // The app's import and the library's import must both become react@19.1.4, not react@~19.1.0.
    serve([
      cdnManifest(new URL(`${npm}/react@~19.1.0/package.json`).href, {
        name: "react",
        version: "19.1.4",
      }),
      cdnBody(
        `${npm}/lib@1.0.0/+esm`,
        'import { state } from "/npm/react@19.1.4/+esm"; export const bump = () => { state.value = 42; };',
      ),
      cdnBody(`${npm}/react@19.1.4/+esm`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "jsdelivr",
      versions: { lib: "1.0.0", react: "~19.1.0" },
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.4/+esm`]);
  });

  it("leaves an explicit URL import in the user's files as written", async () => {
    const url = `${npm}/react@19.0.0/+esm`;
    serve([cdnBody(url, "export const actual = 42;")]);
    const result = await buildCdnCase(`export { actual } from "${url}";`, {
      cdn: "jsdelivr",
      versions: { react: "19.1.0" },
    });
    expect(cdnModuleIds(result)).toEqual([url]);
  });
});

describe("a versions pin on a package named like a Node builtin", () => {
  const root = "https://unpkg.com/events@3.3.0";
  const eventsPackage = [
    cdnManifest(`${root}/package.json`, { name: "events", version: "3.3.0", main: "./events.js" }),
    cdnBody(`${root}/events.js`, "module.exports = { actual: 42 };"),
  ];
  const source = 'import events from "events"; export const actual = events.actual;';

  it("loads the npm package for an import in the user's files in a browser build", async () => {
    serve(eventsPackage);
    const result = await buildCdnCase(source, { cdn: "unpkg", versions: { events: "3.3.0" } });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  const externalCases: Array<{
    name: string;
    versions: Record<string, string>;
    options: { platform?: "node"; external?: string[] };
  }> = [
    { name: "without a pin", versions: {}, options: {} },
    { name: "on the node platform", versions: { events: "3.3.0" }, options: { platform: "node" } },
    {
      name: "when esbuild lists it as external",
      versions: { events: "3.3.0" },
      options: { external: ["events"] },
    },
  ];
  it.each(externalCases)("keeps the import external $name", async ({ versions, options }) => {
    const result = await buildCdnCase(
      source,
      { cdn: "unpkg", versions },
      { format: "esm", ...options },
    );
    const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
      (output) => output.imports,
    );
    expect(imports).toEqual([{ path: "events", kind: "import-statement", external: true }]);
  });

  it("keeps node:events external even when events is pinned", async () => {
    const result = await buildCdnCase(
      'import events from "node:events"; export const actual = events;',
      { cdn: "unpkg", versions: { events: "3.3.0" } },
      { format: "esm" },
    );
    const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
      (output) => output.imports,
    );
    expect(imports).toEqual([{ path: "node:events", kind: "import-statement", external: true }]);
  });

  it("loads the pinned npm package for a require() that its importer does not declare", async () => {
    serve([
      cdnManifest("https://unpkg.com/safe@1.0.0/package.json", {
        name: "safe",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/safe@1.0.0/index.js", 'module.exports = require("events");'),
      ...eventsPackage,
    ]);
    const result = await buildCdnCase(
      'import safe from "safe"; export const actual = safe.actual;',
      { cdn: "unpkg", versions: { safe: "1.0.0", events: "3.3.0" } },
    );
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

// An entry in the project's `package.json` says the same as a pin: in a browser build, the
// name means the npm package. Each test writes a real `package.json` into a temporary
// directory, which is the `resolveDir` of the source.
describe("a project package.json entry for a package named like a Node builtin", () => {
  const root = "https://unpkg.com/events@3.3.0";
  /** The npm package `events`, which the project declares as `^3.0.0`. */
  const eventsPackage = [
    cdnManifest(new URL("https://unpkg.com/events@^3.0.0/package.json").href, {
      name: "events",
      version: "3.3.0",
      main: "./events.js",
    }),
    cdnBody(`${root}/events.js`, "module.exports = { actual: 42 };"),
  ];
  const source = 'import events from "events"; export const actual = events.actual;';
  const declared = { dependencies: { events: "^3.0.0" } };

  let projectDirectory = "";
  beforeEach(async () => {
    projectDirectory = await mkdtemp(join(tmpdir(), "cdn-imports-builtin-name-"));
  });
  afterEach(async () => {
    await rm(projectDirectory, { recursive: true, force: true });
  });

  /** Builds `contents` as a file of the project whose `package.json` is `manifest`. */
  async function buildInProject(
    manifest: object,
    contents: string,
    plugin: Options = {},
    options: BuildOptions = {},
  ) {
    await writeFile(join(projectDirectory, "package.json"), JSON.stringify(manifest));
    return buildCdnCase(
      contents,
      { cdn: "unpkg", ...plugin },
      { stdin: { contents, resolveDir: join(projectDirectory, "src") }, ...options },
    );
  }

  function importsOf(result: Awaited<ReturnType<typeof buildCdnCase>>) {
    return Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports);
  }

  it.each(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"])(
    "loads the npm package in a browser build when %s declares it",
    async (field) => {
      serve(eventsPackage);
      const result = await buildInProject({ [field]: { events: "^3.0.0" } }, source);
      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
      expect(cdnModuleIds(result)).toEqual([`${root}/events.js`]);
    },
  );

  it.each([
    { name: "esm.sh", cdn: "esm", url: `${esm}/events@3.3.0?target=es2022`, base: esm },
    { name: "jsDelivr", cdn: "jsdelivr", url: `${npm}/events@3.3.0/+esm`, base: npm },
  ] as const)("loads the CDN build of the npm package on $name", async ({ cdn, url, base }) => {
    serve([
      cdnManifest(new URL(`${base}/events@^3.0.0/package.json`).href, {
        name: "events",
        version: "3.3.0",
      }),
      cdnBody(url, "export default { actual: 42 };"),
    ]);
    const result = await buildInProject(declared, source, { cdn });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([url]);
  });

  it("loads a subpath of the npm package", async () => {
    serve([
      cdnManifest(new URL("https://unpkg.com/stream@^0.0.3/package.json").href, {
        name: "stream",
        version: "0.0.3",
      }),
      cdnBody("https://unpkg.com/stream@0.0.3/promises.js", "exports.actual = 42;"),
    ]);
    const result = await buildInProject(
      { dependencies: { stream: "^0.0.3" } },
      'export { actual } from "stream/promises";',
    );
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("loads the package that an npm: alias names", async () => {
    serve([
      cdnManifest(new URL("https://unpkg.com/eventemitter3@^5.0.0/package.json").href, {
        name: "eventemitter3",
        version: "5.0.1",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/eventemitter3@5.0.1/index.js", "module.exports = { actual: 42 };"),
    ]);
    const result = await buildInProject(
      { dependencies: { events: "npm:eventemitter3@^5.0.0" } },
      source,
    );
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("uses the file that a packageJson path names", async () => {
    await writeFile(join(projectDirectory, "package.json"), JSON.stringify(declared));
    serve(eventsPackage);
    // The source comes from stdin and has no resolveDir.
    const result = await buildCdnCase(source, { cdn: "unpkg", packageJson: projectDirectory });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("gives way to a versions pin for the version", async () => {
    serve([
      cdnManifest("https://unpkg.com/events@3.1.0/package.json", {
        name: "events",
        version: "3.1.0",
        main: "./events.js",
      }),
      cdnBody("https://unpkg.com/events@3.1.0/events.js", "module.exports = { actual: 42 };"),
    ]);
    const result = await buildInProject(declared, source, { versions: { events: "3.1.0" } });
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/events@3.1.0/events.js"]);
  });

  const externalCases: Array<{
    name: string;
    manifest: object;
    plugin?: Options;
    options?: BuildOptions;
  }> = [
    {
      name: "when the project does not declare it",
      manifest: { dependencies: { other: "1.0.0" } },
    },
    {
      name: "when the project declares it with a range that a CDN cannot resolve",
      manifest: { dependencies: { events: "workspace:*" } },
    },
    { name: "on the node platform", manifest: declared, options: { platform: "node" } },
    { name: "on the neutral platform", manifest: declared, options: { platform: "neutral" } },
    {
      name: "when esbuild lists it as external",
      manifest: declared,
      options: { external: ["events"] },
    },
    { name: "with packageJson: false", manifest: declared, plugin: { packageJson: false } },
  ];
  it.each(externalCases)(
    "keeps the import external $name",
    async ({ manifest, plugin, options }) => {
      // No route is served: a request for events would fail the ledger.
      const result = await buildInProject(manifest, source, plugin, { format: "esm", ...options });
      expect(importsOf(result)).toEqual([
        { path: "events", kind: "import-statement", external: true },
      ]);
    },
  );

  it("keeps node:events external even when the project declares events", async () => {
    const result = await buildInProject(
      declared,
      'import events from "node:events"; export const actual = events;',
      {},
      { format: "esm" },
    );
    expect(importsOf(result)).toEqual([
      { path: "node:events", kind: "import-statement", external: true },
    ]);
  });

  it("keeps a builtin that the project does not declare external beside one that it declares", async () => {
    serve(eventsPackage);
    const result = await buildInProject(
      declared,
      'import events from "events"; import "buffer"; export const actual = events.actual;',
      {},
      { format: "esm" },
    );
    expect(importsOf(result)).toEqual([
      { path: "buffer", kind: "import-statement", external: true },
    ]);
    expect(cdnModuleIds(result)).toEqual([`${root}/events.js`]);
  });
});

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else fails the test.

const answer = "export const actual = 42;";

// A `versions` pin is the first rule for the version of a request. A version that the build
// already has is the third. A CDN build can bring a second version of a pinned package by the
// path of a build file, as esm.sh's build of `react-dom` does for React. A later package URL
// for the pinned package must still get the pin.
describe("a versions pin for a package URL in a CDN build", () => {
  const esm = "https://esm.sh";
  const es2022 = "?target=es2022";
  const renderer = `${esm}/renderer@1.0.0${es2022}`;
  const newerBuildFile = `${esm}/dep@1.5.0/es2022/dep.mjs`;
  const library = `${esm}/library@1.0.0${es2022}`;
  const pinned = `${esm}/dep@1.2.0${es2022}`;

  it.each([
    { written: "a range", url: `/dep@^1.0.0${es2022}` },
    { written: "another exact version", url: `/dep@1.0.0${es2022}` },
    { written: "the pin itself", url: `/dep@1.2.0${es2022}` },
  ])(
    "wins over a newer version that a build file path brought, when the URL names $written",
    async ({ url }) => {
      serve([
        // The build file is resolved when this module is read, before the library is loaded.
        cdnBody(
          renderer,
          `import "/dep@1.5.0/es2022/dep.mjs"; export { actual } from "/library@1.0.0${es2022}";`,
        ),
        cdnBody(newerBuildFile, "globalThis.newer = true;"),
        cdnBody(library, `export { actual } from "${url}";`),
        cdnBody(pinned, answer),
      ]);
      const result = await buildCdnCaseWithWarnings('export { actual } from "renderer@1.0.0";', {
        cdn: "esm",
        versions: { dep: "1.2.0" },
      });
      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
      expectCdnModuleIds(result, [renderer, newerBuildFile, library, pinned]);
    },
  );
});

it("gives a bare import that build.external leaves in a CDN build the version that build.deps names", async () => {
  // esm.sh leaves `import "react"` in the build of react-dom. A CDN build has no package.json,
  // so the version comes from `build.deps`, as it does for a URL in the build.
  serve([
    cdnBody(
      `${esm}/react-dom@19.1.0?deps=react%4019.1.0&target=es2022&external=react`,
      'export { version as actual } from "react";',
    ),
    cdnBody(
      `${esm}/react@19.1.0?deps=react%4019.1.0&target=es2022&external=react`,
      'export const version = "19.1.0";',
    ),
  ]);
  const result = await buildCdnCase('export { actual } from "react-dom";', {
    cdn: "esm",
    versions: { "react-dom": "19.1.0" },
    build: { deps: ["react@19.1.0"], external: ["react"] },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("19.1.0");
});
