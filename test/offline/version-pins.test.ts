import { describe, expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const npm = "https://cdn.jsdelivr.net/npm";
const esm = "https://esm.sh";

function cdnInputs(result: Awaited<ReturnType<typeof buildCdnCase>>) {
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith("cdn-imports:"))
    .map((input) => input.slice("cdn-imports:".length))
    .sort();
}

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
    expect(cdnInputs(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.0/+esm`]);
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
    expect(cdnInputs(result)).toEqual([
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
    expect(cdnInputs(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.4/+esm`]);
  });

  it("leaves an explicit URL import in the user's files as written", async () => {
    const url = `${npm}/react@19.0.0/+esm`;
    serve([cdnBody(url, "export const actual = 42;")]);
    const result = await buildCdnCase(`export { actual } from "${url}";`, {
      cdn: "jsdelivr",
      versions: { react: "19.1.0" },
    });
    expect(cdnInputs(result)).toEqual([url]);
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
