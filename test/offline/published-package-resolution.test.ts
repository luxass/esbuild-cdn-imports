import type { Metafile } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();

type Route = Parameters<typeof serve>[0][number];
type ImportKind = "import" | "require";

const rawProviders: { provider: string; base: string; options: Options }[] = [
  { provider: "UNPKG", base: "https://unpkg.com", options: { cdn: "unpkg" } },
  {
    provider: "jsDelivr",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", mode: "published" },
  },
];

const KNOWN_EXTENSIONS = ".js .mjs .cjs .json .jsx .ts .mts .cts .tsx .css .wasm .node".split(" ");

// Candidate order from the specification. A probe stops at the first 2xx response.
const PROBE_SUFFIXES: Record<ImportKind, string[]> = {
  require: ".js .json .node .cjs /index.js /index.json /index.node /index.cjs".split(" "),
  import: ".js .mjs .json /index.js /index.mjs /index.json".split(" "),
};

function missing(url: string): Route {
  return { url, response: () => new HttpResponse(null, { status: 404 }) };
}

/**
 * Routes of one probe: a 404 for each candidate before `hit`. The probe requests the hit with
 * GET and the loader reuses that response, so the file's own route answers it. Without `hit`,
 * every candidate misses.
 */
function probeRoutes(path: string, kind: ImportKind, hit?: string): Route[] {
  const suffixes = PROBE_SUFFIXES[kind];
  const misses = hit === undefined ? suffixes : suffixes.slice(0, suffixes.indexOf(hit));
  return misses.map((suffix) => missing(path + suffix));
}

/**
 * Routes of a package that is requested by the exact version its manifest reports: one manifest
 * GET and one GET per file. `id` is `name@version`. The manifest has `main: "./index.js"` unless
 * `fields` replaces it.
 */
function packageRoutes(
  base: string,
  id: string,
  files: Record<string, string>,
  fields: Record<string, unknown> = { main: "./index.js" },
): Route[] {
  const versionStart = id.lastIndexOf("@");
  const manifest = { name: id.slice(0, versionStart), version: id.slice(versionStart + 1) };
  return [
    cdnManifest(`${base}/${id}/package.json`, { ...manifest, ...fields }),
    ...Object.entries(files).map(([path, body]) => cdnBody(`${base}/${id}/${path}`, body)),
  ];
}

/** Build entry that reads `actual` from a specifier. */
function entrySource(kind: ImportKind, specifier: string): string {
  const quoted = JSON.stringify(specifier);
  return kind === "require"
    ? `export const actual = require(${quoted}).actual;`
    : `export { actual } from ${quoted};`;
}

/** CDN module that passes `actual` on from a specifier. */
function forward(kind: ImportKind, specifier: string): string {
  const quoted = JSON.stringify(specifier);
  return kind === "require"
    ? `module.exports = require(${quoted});`
    : `export { actual } from ${quoted};`;
}

/** CDN module that defines `actual`, written for the loader that `path` selects. */
function leaf(kind: ImportKind, value: unknown, path = ""): string {
  if (path.endsWith(".json")) return JSON.stringify({ actual: value });
  const json = JSON.stringify(value);
  return kind === "require" ? `exports.actual = ${json};` : `export const actual = ${json};`;
}

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function expectCdnInputs(result: { metafile?: Metafile }, urls: string[]) {
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
  expect(inputs.sort()).toEqual(urls.map((url) => `cdn-imports:${url}`).sort());
}

function outputImports(result: { metafile?: Metafile }) {
  return Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports);
}

describe.each(rawProviders)("published package resolution on $provider", (rawProvider) => {
  const { provider, base, options } = rawProvider;
  const root = `${base}/pkg@1.0.0`;
  const rawPackage = (
    id: string,
    files: Record<string, string>,
    fields?: Record<string, unknown>,
  ) => packageRoutes(base, id, files, fields);

  describe("version and manifest", () => {
    it("puts every file URL under the exact version the manifest reports", async () => {
      const exact = `${base}/pkg@1.4.0`;
      serve([
        cdnManifest(`${base}/pkg@latest/package.json`, {
          name: "pkg",
          version: "1.4.0",
          main: "./index.js",
        }),
        cdnBody(`${exact}/index.js`, forward("import", "./child.js")),
        cdnBody(`${exact}/child.js`, leaf("import", 42)),
      ]);
      const result = await buildCdnCase(entrySource("import", "pkg"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${exact}/index.js`, `${exact}/child.js`]);
    });

    it("keeps the selected version and warns when the manifest reports no version", async () => {
      const moving = `${base}/pkg@latest`;
      serve([
        cdnManifest(`${moving}/package.json`, { name: "pkg", main: "./index.js" }),
        cdnBody(`${moving}/index.js`, leaf("import", 42)),
      ]);
      const result = await buildCdnCaseWithWarnings(entrySource("import", "pkg"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${moving}/index.js`]);
      // The module ID holds a tag, which the plugin now reports on every CDN and in both modes.
      expect(result.warnings.map(({ text }) => text)).toEqual([
        expect.stringContaining(`Could not read the exact version of pkg@latest from ${provider}`),
      ]);
    });

    it("requests the manifest once for two imports of one package and version", async () => {
      serve(
        rawPackage("pkg@1.0.0", {
          "index.js": "export const main = 40;",
          "feature.js": "export const feature = 2;",
        }),
      );
      const result = await buildCdnCase(
        `import { main } from "pkg@1.0.0";
         import { feature } from "pkg@1.0.0/feature.js";
         export const actual = main + feature;`,
        options,
      );
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${root}/index.js`, `${root}/feature.js`]);
    });

    const entryVersionCases: {
      rule: string;
      specifier: string;
      versions?: Record<string, string>;
      selected: string;
      exact: string;
    }[] = [
      {
        rule: "a versions pin over the specifier",
        specifier: "pkg@1.0.0",
        versions: { pkg: "2.0.0" },
        selected: "2.0.0",
        exact: "2.0.0",
      },
      { rule: "the specifier version", specifier: "pkg@1.0.0", selected: "1.0.0", exact: "1.0.0" },
      { rule: "latest as the last resort", specifier: "pkg", selected: "latest", exact: "3.0.0" },
    ];

    it.each(entryVersionCases)(
      "selects $rule for an import from the build entry",
      async ({ specifier, versions, selected, exact }) => {
        const file = `${base}/pkg@${exact}/index.js`;
        serve([
          cdnManifest(`${base}/pkg@${selected}/package.json`, {
            name: "pkg",
            version: exact,
            main: "./index.js",
          }),
          cdnBody(file, leaf("import", 42)),
        ]);
        const result = await buildCdnCase(entrySource("import", specifier), {
          ...options,
          versions,
        });
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [file]);
      },
    );

    const declaredVersionCases: {
      rule: string;
      specifier: string;
      versions?: Record<string, string>;
      declared: Record<string, Record<string, string>>;
      selected: string;
    }[] = [
      {
        rule: "a versions pin over the specifier",
        specifier: "dep@2.0.0",
        versions: { dep: "3.0.0" },
        declared: { dependencies: { dep: "1.2.0" } },
        selected: "3.0.0",
      },
      {
        rule: "a versions pin over a declared range that it satisfies",
        specifier: "dep",
        versions: { dep: "3.4.0" },
        declared: { dependencies: { dep: "^3.1.0" } },
        selected: "3.4.0",
      },
      {
        // A peer dependency must be the app's copy, whatever range the package wrote.
        rule: "a versions pin over a peer range that it does not satisfy",
        specifier: "dep",
        versions: { dep: "3.0.0" },
        declared: { peerDependencies: { dep: "^1.2.0" } },
        selected: "3.0.0",
      },
      {
        rule: "the specifier over a declared range",
        specifier: "dep@2.0.0",
        declared: { dependencies: { dep: "1.2.0" } },
        selected: "2.0.0",
      },
      {
        rule: "optionalDependencies first",
        specifier: "dep",
        declared: {
          peerDependencies: { dep: "1.3.0" },
          dependencies: { dep: "1.2.0" },
          optionalDependencies: { dep: "1.1.0" },
        },
        selected: "1.1.0",
      },
      {
        rule: "dependencies before peerDependencies",
        specifier: "dep",
        declared: { peerDependencies: { dep: "1.3.0" }, dependencies: { dep: "1.2.0" } },
        selected: "1.2.0",
      },
      {
        rule: "peerDependencies last",
        specifier: "dep",
        declared: { peerDependencies: { dep: "1.3.0" } },
        selected: "1.3.0",
      },
    ];

    it.each(declaredVersionCases)(
      "selects $rule inside a package",
      async ({ specifier, versions, declared, selected }) => {
        serve([
          ...rawPackage(
            "parent@1.0.0",
            { "index.js": forward("require", specifier) },
            { main: "./index.js", ...declared },
          ),
          ...rawPackage(`dep@${selected}`, { "index.js": leaf("require", selected) }),
        ]);
        const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), {
          ...options,
          versions,
        });
        expect(valueOf(result)).toBe(selected);
        expectCdnInputs(result, [
          `${base}/parent@1.0.0/index.js`,
          `${base}/dep@${selected}/index.js`,
        ]);
      },
    );

    it("requests only pinned URLs for an undeclared require of a pinned dependency", async () => {
      // Models debug requiring its optional peer supports-color: the parent manifest does not list it.
      serve([
        ...rawPackage("parent@4.4.3", { "index.js": forward("require", "dep") }),
        ...rawPackage("dep@5.5.0", { "index.js": leaf("require", 42) }),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent"), {
        ...options,
        versions: { parent: "4.4.3", dep: "5.5.0" },
      });
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${base}/parent@4.4.3/index.js`, `${base}/dep@5.5.0/index.js`]);
    });

    it.each(["dep", "dep/feature.js", "@scope/dep", "@scope/dep/feature.js"])(
      "selects latest for the undeclared import %s without an unversioned request",
      async (specifier) => {
        const name = specifier.replace(/\/feature\.js$/u, "");
        const file = `${base}/${name}@2.1.0/${specifier === name ? "index.js" : "feature.js"}`;
        serve([
          ...rawPackage("parent@1.0.0", { "index.js": forward("import", specifier) }),
          cdnManifest(`${base}/${name}@latest/package.json`, {
            name,
            version: "2.1.0",
            main: "./index.js",
          }),
          cdnBody(file, leaf("import", 42)),
        ]);
        const result = await buildCdnCase(entrySource("import", "parent@1.0.0"), options);
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [`${base}/parent@1.0.0/index.js`, file]);
      },
    );

    it("uses the package's own version when it imports its own name", async () => {
      serve(
        rawPackage("pkg@1.4.0", {
          "index.js": forward("require", "pkg/feature.js"),
          "feature.js": leaf("require", 42),
        }),
      );
      const result = await buildCdnCase(entrySource("require", "pkg@1.4.0"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${base}/pkg@1.4.0/index.js`, `${base}/pkg@1.4.0/feature.js`]);
    });

    it("loads one dependency file, and asks the CDN once, for two ranges that share a version", async () => {
      const dependency = { name: "dep", version: "1.4.0", main: "./index.js" };
      const declares = (dependencies: Record<string, string>) => ({
        main: "./index.js",
        dependencies,
      });
      serve([
        // "a" imports "b", so its own request for dep@^1.0.0 is the first one in every run.
        ...rawPackage(
          "a@1.0.0",
          { "index.js": 'export { token as first } from "dep"; export { second } from "b";' },
          declares({ dep: "^1.0.0", b: "1.0.0" }),
        ),
        ...rawPackage(
          "b@1.0.0",
          { "index.js": 'export { token as second } from "dep";' },
          declares({ dep: "^1.2.0" }),
        ),
        // The first range costs one manifest GET. `new URL` encodes `^` as the plugin's fetch does.
        // The second range allows the version that the build already has, so it costs nothing.
        cdnManifest(new URL(`${base}/dep@^1.0.0/package.json`).href, dependency),
        cdnBody(`${base}/dep@1.4.0/index.js`, "export const token = {};"),
      ]);
      const result = await buildCdnCase(
        `import { first, second } from "a@1.0.0";
         export const actual = first === second;`,
        options,
      );
      expect(valueOf(result)).toBe(true);
      expectCdnInputs(result, [
        `${base}/a@1.0.0/index.js`,
        `${base}/b@1.0.0/index.js`,
        `${base}/dep@1.4.0/index.js`,
      ]);
    });

    it.each([
      "workspace:*",
      "file:../x",
      "git+https://github.com/user/repo.git",
      "github:user/repo",
      "*",
      "",
    ])("falls back to latest for the declared range %j", async (range) => {
      serve([
        ...rawPackage(
          "parent@1.0.0",
          { "index.js": forward("require", "dep") },
          { main: "./index.js", dependencies: { dep: range } },
        ),
        cdnManifest(`${base}/dep@latest/package.json`, {
          name: "dep",
          version: "3.0.0",
          main: "./index.js",
        }),
        cdnBody(`${base}/dep@3.0.0/index.js`, leaf("require", 42)),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${base}/parent@1.0.0/index.js`, `${base}/dep@3.0.0/index.js`]);
    });

    it("resolves an npm: alias to the aliased package and range", async () => {
      serve([
        ...rawPackage(
          "parent@1.0.0",
          { "index.js": forward("require", "dep") },
          { main: "./index.js", dependencies: { dep: "npm:other@^2" } },
        ),
        cdnManifest(new URL(`${base}/other@^2/package.json`).href, {
          name: "other",
          version: "2.3.0",
          main: "./index.js",
        }),
        cdnBody(`${base}/other@2.3.0/index.js`, leaf("require", 42)),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${base}/parent@1.0.0/index.js`, `${base}/other@2.3.0/index.js`]);
    });

    it.each([
      { failure: "a 404", attempts: 1, response: () => new HttpResponse(null, { status: 404 }) },
      // A failed connection is tried three times before the plugin gives up on the manifest.
      { failure: "a network error", attempts: 3, response: () => HttpResponse.error() },
    ])(
      "requests the specifier's own path when the manifest request fails with $failure",
      async ({ response, attempts }) => {
        const file = `${base}/pkg@1.2.3/feature.js`;
        serve([
          ...Array.from({ length: attempts }, () => ({
            url: `${base}/pkg@1.2.3/package.json`,
            response,
          })),
          cdnBody(file, leaf("import", 42)),
        ]);
        const result = await buildCdnCaseWithWarnings(
          entrySource("import", "pkg@1.2.3/feature.js"),
          options,
        );
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [file]);
        // The fallback skips the entry fields and dependency versions, so the build says so.
        expect(result.warnings.map(({ text }) => text)).toEqual([
          expect.stringContaining("Could not read package.json of pkg@1.2.3"),
        ]);
      },
    );
  });

  describe("entry selection", () => {
    const kinds = { ".": { import: "./esm.mjs", require: "./cjs.cjs" } };
    const platforms = {
      ".": { browser: "./browser.js", node: "./node.js", default: "./other.js" },
    };
    const modules = { ".": { module: "./module.js", default: "./other.js" } };
    const legacy = { module: "./module.js", main: "./main.js" };
    const entryCases: {
      entry: string;
      kind: ImportKind;
      platform?: "browser" | "node";
      fields: Record<string, unknown>;
      file: string;
    }[] = [
      { entry: "exports import", kind: "import", fields: { exports: kinds }, file: "esm.mjs" },
      { entry: "exports require", kind: "require", fields: { exports: kinds }, file: "cjs.cjs" },
      {
        entry: "exports browser",
        kind: "import",
        fields: { exports: platforms },
        file: "browser.js",
      },
      {
        entry: "exports node",
        kind: "import",
        platform: "node",
        fields: { exports: platforms },
        file: "node.js",
      },
      { entry: "exports module", kind: "import", fields: { exports: modules }, file: "module.js" },
      {
        entry: "legacy browser string",
        kind: "import",
        fields: { ...legacy, browser: "./browser.js" },
        file: "browser.js",
      },
      { entry: "legacy module for import", kind: "import", fields: legacy, file: "module.js" },
      { entry: "legacy main for require", kind: "require", fields: legacy, file: "main.js" },
    ];

    it.each(entryCases)("still selects the $entry entry", async (entryCase) => {
      const { kind, platform, fields, file } = entryCase;
      serve(rawPackage("pkg@1.0.0", { [file]: leaf(kind, file) }, fields));
      const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), options, { platform });
      expect(valueOf(result)).toBe(file);
      expectCdnInputs(result, [`${root}/${file}`]);
    });

    it("rejects a subpath that the exports map does not expose", async () => {
      serve(rawPackage("pkg@1.0.0", {}, { exports: { ".": "./index.js" } }));
      await expect(
        buildCdnCase(entrySource("import", "pkg@1.0.0/private.js"), options),
      ).rejects.toThrow("Cannot resolve");
    });

    it.each(["import", "require"] as const)(
      "probes index when %s loads a package with no entry field",
      async (kind) => {
        serve([
          ...rawPackage("pkg@1.0.0", { "index.js": leaf(kind, 42) }, {}),
          ...probeRoutes(`${root}/index`, kind, ".js"),
        ]);
        const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), options);
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [`${root}/index.js`]);
      },
    );
  });

  describe("extension and directory probing", () => {
    it.each(KNOWN_EXTENSIONS)(
      "requests a %s path as written without a probe",
      async (extension) => {
        const file = `file${extension}`;
        serve(
          rawPackage("pkg@1.0.0", {
            "index.js": forward("import", `./${file}`),
            // The leaf is JavaScript (or JSON for .json), whatever the extension says.
            [file]: leaf("import", 42, file),
          }),
        );
        const result = await buildCdnCase(
          entrySource("import", "pkg@1.0.0"),
          options,
          // esbuild would parse a .css file as a stylesheet, and it has no loader for a .wasm
          // or .node file; this test is about the request.
          [".css", ".wasm", ".node"].includes(extension)
            ? { loader: { [extension]: "js" } }
            : undefined,
        );
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [`${root}/index.js`, `${root}/${file}`]);
      },
    );

    const probeCases = (["require", "import"] as const).flatMap((kind) =>
      PROBE_SUFFIXES[kind].map((hit) => ({ kind, hit })),
    );

    it.each(probeCases)(
      "probes a relative $kind in order and stops at $hit",
      async ({ kind, hit }) => {
        serve([
          ...rawPackage("pkg@1.0.0", {
            "index.js": forward(kind, "./child"),
            [`child${hit}`]: leaf(kind, hit, hit),
          }),
          ...probeRoutes(`${root}/child`, kind, hit),
        ]);
        // esbuild has no loader for a .node file, and the leaf here is JavaScript; this test is
        // about the order of the requests.
        const result = await buildCdnCase(
          entrySource(kind, "pkg@1.0.0"),
          options,
          hit.endsWith(".node") ? { loader: { ".node": "js" } } : undefined,
        );
        expect(valueOf(result)).toBe(hit);
        expectCdnInputs(result, [`${root}/index.js`, `${root}/child${hit}`]);
      },
    );

    it.each([
      { main: "./source", kind: "require", hit: "/index.js", file: "source/index.js" },
      { main: "index", kind: "import", hit: ".js", file: "index.js" },
    ] as const)("probes the package entry main: $main to $file", async (entryCase) => {
      const { main, kind, hit, file } = entryCase;
      serve([
        ...rawPackage("pkg@1.0.0", { [file]: leaf(kind, 42) }, { main }),
        ...probeRoutes(`${root}/${main.replace("./", "")}`, kind, hit),
      ]);
      const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${root}/${file}`]);
    });

    it.each(["import", "require"] as const)(
      "probes a subpath that %s reaches without an exports map",
      async (kind) => {
        serve([
          ...rawPackage("pkg@1.0.0", { "get.js": leaf(kind, 42) }),
          ...probeRoutes(`${root}/get`, kind, ".js"),
        ]);
        const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0/get"), options);
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [`${root}/get.js`]);
      },
    );

    it("probes a relative import inside an explicit-URL module", async () => {
      const entry = `${base}/api@1.9.0/build/esm/index.js`;
      const utils = `${base}/api@1.9.0/build/esm/baggage/utils`;
      serve([
        cdnBody(entry, forward("import", "./baggage/utils")),
        ...probeRoutes(utils, "import", ".js"),
        cdnBody(`${utils}.js`, leaf("import", 42)),
      ]);
      const result = await buildCdnCase(entrySource("import", entry), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [entry, `${utils}.js`]);
    });

    it.each(["util.inspect", "es.string.trim"])(
      "probes ./%s because its extension is not a known file type",
      async (name) => {
        serve([
          ...rawPackage("pkg@1.0.0", {
            "index.js": forward("require", `./${name}`),
            [`${name}.js`]: leaf("require", 42),
          }),
          ...probeRoutes(`${root}/${name}`, "require", ".js"),
        ]);
        const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options);
        expect(valueOf(result)).toBe(42);
        expectCdnInputs(result, [`${root}/index.js`, `${root}/${name}.js`]);
      },
    );

    it.each([
      { kind: "require", specifier: "./util.inspect" },
      { kind: "import", specifier: "./data" },
    ] as const)("requests $specifier unchanged when every $kind probe misses", async (missCase) => {
      const { kind, specifier } = missCase;
      const name = specifier.slice(2);
      serve([
        ...rawPackage("pkg@1.0.0", {
          "index.js": forward(kind, specifier),
          [name]: leaf(kind, 42),
        }),
        ...probeRoutes(`${root}/${name}`, kind),
      ]);
      const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${root}/index.js`, `${root}/${name}`]);
    });

    it("reuses one probe result for two modules that import the same path", async () => {
      serve([
        ...rawPackage("pkg@1.0.0", {
          "index.js": `import { token as first } from "./a.js";
                       import { token as second } from "./b.js";
                       export const actual = first === second;`,
          "a.js": 'export { token } from "./shared";',
          "b.js": 'export { token } from "./shared";',
          "shared/index.js": "export const token = {};",
        }),
        // The ledger allows each of these probe requests exactly once.
        ...probeRoutes(`${root}/shared`, "import", "/index.js"),
      ]);
      const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe(true);
      expectCdnInputs(result, [
        `${root}/index.js`,
        `${root}/a.js`,
        `${root}/b.js`,
        `${root}/shared/index.js`,
      ]);
    });
  });

  describe("browser field object", () => {
    const replacement = { "./lib/node.js": "./lib/browser.js" };
    const emptiness = (specifier: string) =>
      `const excluded = require(${JSON.stringify(specifier)});
       exports.actual = typeof excluded + ":" + Object.keys(excluded).length;`;

    it.each(["import", "require"] as const)(
      "replaces the legacy entry file for %s",
      async (kind) => {
        serve(
          rawPackage(
            "pkg@1.0.0",
            { "lib/browser.js": leaf(kind, "browser") },
            { main: "./lib/node.js", browser: replacement },
          ),
        );
        const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), options);
        expect(valueOf(result)).toBe("browser");
        expectCdnInputs(result, [`${root}/lib/browser.js`]);
      },
    );

    it.each([
      { specifier: "./node", key: "./lib/node" },
      { specifier: "./node", key: "./lib/node.js" },
      { specifier: "./node", key: "./lib/node.json" },
      { specifier: "./node", key: "./lib/node/index.js" },
      { specifier: "./node.js", key: "./lib/node.js" },
    ])(
      "replaces require($specifier) in lib/index.js through the key $key",
      async ({ specifier, key }) => {
        // The map answers before any probe, so the Node file costs no request at all.
        serve(
          rawPackage(
            "pkg@1.0.0",
            {
              "lib/index.js": forward("require", specifier),
              "lib/browser.js": leaf("require", "browser"),
            },
            { main: "./lib/index.js", browser: { [key]: "./lib/browser.js" } },
          ),
        );
        const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options);
        expect(valueOf(result)).toBe("browser");
        expectCdnInputs(result, [`${root}/lib/index.js`, `${root}/lib/browser.js`]);
      },
    );

    it("turns an excluded file into an empty object without a request or a probe", async () => {
      serve(
        rawPackage(
          "pkg@1.0.0",
          { "index.js": emptiness("./util.inspect") },
          { main: "./index.js", browser: { "./util.inspect.js": false } },
        ),
      );
      const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe("object:0");
    });

    it("turns an excluded bare specifier into an empty object", async () => {
      serve(
        rawPackage(
          "pkg@1.0.0",
          { "index.js": emptiness("util") },
          { main: "./index.js", browser: { util: false } },
        ),
      );
      const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe("object:0");
      expect(outputImports(result)).toEqual([]);
    });

    it("loads the package file that the map gives for a bare specifier", async () => {
      serve(
        rawPackage(
          "pkg@1.0.0",
          { "index.js": forward("require", "stream"), "shims/stream.js": leaf("require", "shim") },
          { main: "./index.js", browser: { stream: "./shims/stream.js" } },
        ),
      );
      const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options);
      expect(valueOf(result)).toBe("shim");
      expectCdnInputs(result, [`${root}/index.js`, `${root}/shims/stream.js`]);
      expect(outputImports(result)).toEqual([]);
    });

    it("ignores the map on the node platform", async () => {
      serve(
        rawPackage(
          "pkg@1.0.0",
          {
            // The require stays inside a function: the test sandbox has no `require` to call.
            "lib/node.js": `exports.actual = "node";
                            exports.inspect = () => require("util").inspect;`,
          },
          { main: "./lib/node.js", browser: { ...replacement, util: false } },
        ),
      );
      const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), options, {
        platform: "node",
      });
      expect(valueOf(result)).toBe("node");
      expectCdnInputs(result, [`${root}/lib/node.js`]);
      expect(outputImports(result)).toEqual([
        { path: "util", kind: "require-call", external: true },
      ]);
    });

    it("applies each map only inside the package that declares it", async () => {
      const parent = `${base}/parent@1.0.0`;
      const dep = `${base}/dep@2.0.0`;
      serve([
        ...rawPackage(
          "parent@1.0.0",
          {
            "index.js": `exports.actual = [
                           require("./impl.js").value,
                           require("./platform.js").value,
                           ...require("dep").values,
                         ].join();`,
            "impl.browser.js": 'exports.value = "parent browser impl";',
            "platform.js": 'exports.value = "parent platform";',
          },
          {
            main: "./index.js",
            dependencies: { dep: "2.0.0" },
            browser: { "./impl.js": "./impl.browser.js" },
          },
        ),
        ...rawPackage(
          "dep@2.0.0",
          {
            "index.js": `exports.values = [
                           require("./impl.js").value,
                           require("./platform.js").value,
                         ];`,
            "impl.js": 'exports.value = "dep impl";',
            "platform.browser.js": 'exports.value = "dep browser platform";',
          },
          { main: "./index.js", browser: { "./platform.js": "./platform.browser.js" } },
        ),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), options);
      expect(valueOf(result)).toBe(
        "parent browser impl,parent platform,dep impl,dep browser platform",
      );
      expectCdnInputs(result, [
        `${parent}/index.js`,
        `${parent}/impl.browser.js`,
        `${parent}/platform.js`,
        `${dep}/index.js`,
        `${dep}/impl.js`,
        `${dep}/platform.browser.js`,
      ]);
    });
  });

  describe("runtime scheme imports", () => {
    const runtimeModule = (specifier: string) =>
      rawPackage("pkg@1.0.0", {
        "index.js": `export { default as actual } from ${JSON.stringify(specifier)};`,
      });
    const externalImport = (path: string) => [{ path, kind: "import-statement", external: true }];

    it.each(["cloudflare:email", "bun:sqlite"])(
      "leaves %s external and warns once",
      async (specifier) => {
        serve(runtimeModule(specifier));
        // buildCdnCase rejects warnings, so this case passes the same options to esbuild itself.
        const result = await build({
          stdin: { contents: entrySource("import", "pkg@1.0.0") },
          bundle: true,
          format: "esm",
          logLevel: "silent",
          metafile: true,
          write: false,
          plugins: [CDNImports(options)],
        });
        expect(result.warnings).toHaveLength(1);
        expect(result.warnings[0]?.text).toContain(specifier);
        expect(outputImports(result)).toEqual(externalImport(specifier));
      },
    );

    it.each(["cloudflare:email", "bun:sqlite"])(
      "does not warn about %s when esbuild lists it as external",
      async (specifier) => {
        serve(runtimeModule(specifier));
        const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), options, {
          format: "esm",
          external: [specifier],
        });
        expect(outputImports(result)).toEqual(externalImport(specifier));
      },
    );

    it("keeps a node: builtin external without a warning", async () => {
      serve(runtimeModule("node:fs"));
      const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), options, {
        format: "esm",
      });
      expect(outputImports(result)).toEqual(externalImport("node:fs"));
    });
  });
});

describe("jsDelivr require() of a package that is not shared, in auto mode", () => {
  const base = "https://cdn.jsdelivr.net/npm";
  // In auto mode an import gets jsDelivr's build, and a require() of a shared package gets a
  // view of that build. A package that the app's own file requires is shared. So the require()
  // is in the published file of "host", which declares "pkg" as a regular dependency: "pkg" is
  // not shared, and its require() loads published files.
  const options: Options = { cdn: "jsdelivr", packages: { host: { mode: "published" } } };
  const hostRoutes = (requested: string) =>
    packageRoutes(
      base,
      "host@1.0.0",
      { "index.js": 'module.exports = require("pkg");' },
      { main: "./index.js", dependencies: { pkg: requested } },
    );

  it("uses the exact manifest version, the declared range, and probing", async () => {
    const exact = `${base}/pkg@1.4.0`;
    serve([
      ...hostRoutes("latest"),
      cdnManifest(`${base}/pkg@latest/package.json`, {
        name: "pkg",
        version: "1.4.0",
        main: "./lib/index.js",
        dependencies: { dep: "^2.0.0" },
      }),
      cdnBody(
        `${exact}/lib/index.js`,
        'exports.actual = require("./child").value + require("dep").value;',
      ),
      ...probeRoutes(`${exact}/lib/child`, "require", ".js"),
      cdnBody(`${exact}/lib/child.js`, "exports.value = 40;"),
      cdnManifest(new URL(`${base}/dep@^2.0.0/package.json`).href, {
        name: "dep",
        version: "2.3.0",
        main: "./index.js",
      }),
      cdnBody(`${base}/dep@2.3.0/index.js`, "exports.value = 2;"),
    ]);
    const result = await buildCdnCase(entrySource("require", "host@1.0.0"), options);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [
      `${base}/host@1.0.0/index.js`,
      `${exact}/lib/index.js`,
      `${exact}/lib/child.js`,
      `${base}/dep@2.3.0/index.js`,
    ]);
  });

  it("applies the browser field object to a required package", async () => {
    serve([
      ...hostRoutes("1.0.0"),
      ...packageRoutes(
        base,
        "pkg@1.0.0",
        {
          "lib/browser.js": `const excluded = [require("./inspect"), require("util")];
                             exports.actual = excluded.map((value) => Object.keys(value).length).join();`,
        },
        {
          main: "./lib/node.js",
          browser: { "./lib/node.js": "./lib/browser.js", "./lib/inspect.js": false, util: false },
        },
      ),
    ]);
    const result = await buildCdnCase(entrySource("require", "host@1.0.0"), options);
    expect(valueOf(result)).toBe("0,0");
  });
});

const transformedCases: {
  module: string;
  options: Options;
  entry: string;
  specifier: string;
  dependency: string;
}[] = [
  {
    module: "an esm.sh module",
    options: { cdn: "esm" },
    entry: "https://esm.sh/pkg@1.0.0",
    // An esm.sh build names a dependency with its target, which is also what the plugin requests.
    specifier: "/dep@2.0.0?target=es2022",
    dependency: "https://esm.sh/dep@2.0.0?target=es2022",
  },
  {
    module: "a jsDelivr +esm module",
    options: { cdn: "jsdelivr" },
    entry: "https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm",
    specifier: "/npm/dep@2.0.0/+esm",
    dependency: "https://cdn.jsdelivr.net/npm/dep@2.0.0/+esm",
  },
];

// Neither path has a known extension, so a probe would show up as unserved requests.
it.each(transformedCases)(
  "requests $specifier as written from $module without a probe",
  async ({ options, entry, specifier, dependency }) => {
    serve([cdnBody(entry, forward("import", specifier)), cdnBody(dependency, leaf("import", 42))]);
    const result = await buildCdnCase(entrySource("import", entry), options);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [entry, dependency]);
  },
);
