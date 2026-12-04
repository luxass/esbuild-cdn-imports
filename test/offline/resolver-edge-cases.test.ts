import type { BuildResult } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else (a manifest, a probe, a second copy) fails the test.
const serve = useCdnHttp();

type Route = Parameters<typeof serve>[0][number];
type ImportKind = "import" | "require";

const unpkgBase = "https://unpkg.com";
const jsdelivrBase = "https://cdn.jsdelivr.net/npm";
const esmBase = "https://esm.sh";
const unpkg: Options = { cdn: "unpkg" };

// File forms that a probe tries before it looks at a directory.
const FILE_FORMS: Record<ImportKind, string[]> = {
  import: [".js", ".mjs", ".json"],
  require: [".js", ".json", ".node", ".cjs"],
};

function missing(url: string): Route {
  return { url, response: () => new HttpResponse(null, { status: 404 }) };
}

/** Probe routes that answer 404 for `path` plus each suffix. */
function misses(path: string, suffixes: string[]): Route[] {
  return suffixes.map((suffix) => missing(path + suffix));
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

/** Manifest route for a tag or range. `new URL` encodes `^` as the plugin's fetch does. */
function movingManifest(
  base: string,
  name: string,
  requested: string,
  version: string,
  fields: Record<string, unknown> = { main: "./index.js" },
): Route {
  const url = new URL(`${base}/${name}@${requested}/package.json`).href;
  return cdnManifest(url, { name, version, ...fields });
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

/** CDN module that defines `actual`. */
function leaf(kind: ImportKind, value: unknown): string {
  const json = JSON.stringify(value);
  return kind === "require" ? `exports.actual = ${json};` : `export const actual = ${json};`;
}

/** Build entry that compares the `token` export of two specifiers by identity. */
function sameToken(first: string, second: string): string {
  return `import { token as first } from ${JSON.stringify(first)};
          import { token as second } from ${JSON.stringify(second)};
          export const actual = first === second;`;
}

function valueOf(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function cdnInputs(result: BuildResult): string[] {
  return Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
}

/** Checks that esbuild recorded exactly these URLs as CDN module IDs. */
function expectCdnInputs(result: BuildResult, urls: string[]) {
  expect(cdnInputs(result).sort()).toEqual(urls.map((url) => `cdn-imports:${url}`).sort());
}

function outputImports(result: BuildResult) {
  return Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports);
}

function cssOutput(result: BuildResult): string | undefined {
  return result.outputFiles?.find((file) => file.path.endsWith(".css"))?.text;
}

describe("packages named like Node builtins", () => {
  const parentEntry = `${unpkgBase}/parent@1.0.0/index.js`;
  /** `parent@1.0.0`, whose entry requires `specifier` and whose manifest declares `dependencies`. */
  const parentRoutes = (specifier: string, dependencies: Record<string, string>) =>
    packageRoutes(
      unpkgBase,
      "parent@1.0.0",
      { "index.js": forward("require", specifier) },
      { main: "./index.js", dependencies },
    );

  it("loads the declared npm package events at its declared range in a browser build", async () => {
    const events = `${unpkgBase}/events@3.3.0/events.js`;
    serve([
      ...parentRoutes("events", { events: "^3.3.0" }),
      movingManifest(unpkgBase, "events", "^3.3.0", "3.3.0", { main: "./events.js" }),
      cdnBody(events, leaf("require", "npm events")),
    ]);
    const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), unpkg);
    expect(valueOf(result)).toBe("npm events");
    expectCdnInputs(result, [parentEntry, events]);
    expect(outputImports(result)).toEqual([]);
  });

  // None of these bundles runs: the test sandbox has no `require` for the external module.
  const externalCases: {
    specifier: string;
    rule: string;
    platform: "browser" | "node";
    dependencies: Record<string, string>;
  }[] = [
    {
      specifier: "events",
      rule: "declared, on the node platform",
      platform: "node",
      dependencies: { events: "^3.3.0" },
    },
    {
      specifier: "util",
      rule: "undeclared, in a browser build",
      platform: "browser",
      dependencies: {},
    },
    {
      specifier: "node:events",
      rule: "events is declared, in a browser build",
      platform: "browser",
      dependencies: { events: "^3.3.0" },
    },
  ];

  it.each(externalCases)(
    "keeps require($specifier) external when $rule",
    async ({ specifier, platform, dependencies }) => {
      serve(parentRoutes(specifier, dependencies));
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), unpkg, {
        platform,
      });
      expectCdnInputs(result, [parentEntry]);
      expect(outputImports(result)).toEqual([
        { path: specifier, kind: "require-call", external: true },
      ]);
    },
  );

  const declaredDecoder = { string_decoder: "^1.3.0" };
  it.each([
    { platform: "browser", rule: "undeclared", dependencies: {}, requested: "latest" },
    { platform: "node", rule: "undeclared", dependencies: {}, requested: "latest" },
    { platform: "node", rule: "declared", dependencies: declaredDecoder, requested: "^1.3.0" },
  ] as const)(
    'loads the npm package for $rule require("string_decoder/") on the $platform platform',
    async ({ platform, dependencies, requested }) => {
      const decoder = `${unpkgBase}/string_decoder@1.3.0/lib/string_decoder.js`;
      serve([
        ...parentRoutes("string_decoder/", dependencies),
        movingManifest(unpkgBase, "string_decoder", requested, "1.3.0", {
          main: "lib/string_decoder.js",
        }),
        cdnBody(decoder, leaf("require", "npm string_decoder")),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), unpkg, {
        platform,
      });
      expect(valueOf(result)).toBe("npm string_decoder");
      expectCdnInputs(result, [parentEntry, decoder]);
      expect(outputImports(result)).toEqual([]);
    },
  );
});

describe("dotted module names", () => {
  const root = `${unpkgBase}/pkg@1.0.0`;

  // ".map" is no file extension here: core-js publishes modules such as es.array.map.js.
  it.each([
    {
      kind: "require",
      specifier: "../modules/es.array.map",
      main: "./es/index.js",
      file: "modules/es.array.map.js",
    },
    { kind: "import", specifier: "./es.map", main: "./index.js", file: "es.map.js" },
  ] as const)("probes $kind of $specifier and loads $file", async (dottedCase) => {
    const { kind, specifier, main, file } = dottedCase;
    const entry = main.slice(2);
    serve([
      ...packageRoutes(
        unpkgBase,
        "pkg@1.0.0",
        { [entry]: forward(kind, specifier), [file]: leaf(kind, file) },
        { main },
      ),
    ]);
    const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), unpkg);
    expect(valueOf(result)).toBe(file);
    expectCdnInputs(result, [`${root}/${entry}`, `${root}/${file}`]);
  });

  it("requests ./data.json as written without a probe", async () => {
    serve(
      packageRoutes(unpkgBase, "pkg@1.0.0", {
        "index.js": forward("import", "./data.json"),
        "data.json": '{"actual":42}',
      }),
    );
    const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), unpkg);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${root}/index.js`, `${root}/data.json`]);
  });

  it("requests ./style.css as written without a probe", async () => {
    serve(
      packageRoutes(unpkgBase, "pkg@1.0.0", {
        "index.js": 'import "./style.css";',
        "style.css": ".fixture { color: red; }",
      }),
    );
    // No ".css" loader is configured, so only the plugin's own list keeps the path as written.
    const result = await buildCdnCase('import "pkg@1.0.0";', unpkg, { outdir: "out" });
    expect(cssOutput(result)).toMatch(/\.fixture\s*\{/u);
    expectCdnInputs(result, [`${root}/index.js`, `${root}/style.css`]);
  });
});

describe("browser map values that name another package", () => {
  const root = `${unpkgBase}/pkg@1.0.0`;
  const replacement = `${unpkgBase}/isomorphic-ws@5.0.0/browser.js`;
  const declaredWs = { "isomorphic-ws": "^5.0.0" };

  // The ledger has no route for a file named "isomorphic-ws" inside pkg, nor for the package ws.
  it.each([
    { key: "./lib/ws.js", rule: "its declared range", dependencies: declaredWs },
    { key: "./lib/ws.js", rule: "latest when undeclared", dependencies: {} },
    { key: "ws", rule: "its declared range", dependencies: declaredWs },
    { key: "ws", rule: "latest when undeclared", dependencies: {} },
  ] as const)(
    "resolves require($key) to the package isomorphic-ws at $rule",
    async ({ key, dependencies }) => {
      const requested = "isomorphic-ws" in dependencies ? dependencies["isomorphic-ws"] : "latest";
      serve([
        ...packageRoutes(
          unpkgBase,
          "pkg@1.0.0",
          { "index.js": forward("require", key) },
          { main: "./index.js", dependencies, browser: { [key]: "isomorphic-ws" } },
        ),
        movingManifest(unpkgBase, "isomorphic-ws", requested, "5.0.0", { main: "./browser.js" }),
        cdnBody(replacement, leaf("require", "isomorphic-ws")),
      ]);
      const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), unpkg);
      expect(valueOf(result)).toBe("isomorphic-ws");
      expectCdnInputs(result, [`${root}/index.js`, replacement]);
    },
  );

  it("still loads a file of the declaring package for a value that starts with ./", async () => {
    serve(
      packageRoutes(
        unpkgBase,
        "pkg@1.0.0",
        {
          "index.js": forward("require", "./lib/ws.js"),
          "lib/ws-browser.js": leaf("require", "package file"),
        },
        { main: "./index.js", browser: { "./lib/ws.js": "./lib/ws-browser.js" } },
      ),
    );
    const result = await buildCdnCase(entrySource("require", "pkg@1.0.0"), unpkg);
    expect(valueOf(result)).toBe("package file");
    expectCdnInputs(result, [`${root}/index.js`, `${root}/lib/ws-browser.js`]);
  });
});

// Version 3 removed the mode in which UNPKG selected the file by redirect. These cases cover the
// same ground with `mode: "published"`, in which the plugin selects the file from the manifest.
describe('UNPKG with mode: "published"', () => {
  const published: Options = { cdn: "unpkg", mode: "published" };
  const latestDep = (fields: Record<string, unknown> = { main: "./index.js" }) =>
    movingManifest(unpkgBase, "dep", "latest", "1.4.0", fields);

  it.each([
    { conditions: undefined, file: "default.js" },
    { conditions: ["custom"], file: "custom.js" },
  ])(
    "requests $file of dep@1.4.0 for esbuild conditions $conditions, and sends no query",
    async ({ conditions, file }) => {
      const url = `${unpkgBase}/dep@1.4.0/${file}`;
      serve([
        latestDep({ exports: { custom: "./custom.js", default: "./default.js" } }),
        cdnBody(url, leaf("import", 42)),
      ]);
      const result = await buildCdnCase(entrySource("import", "dep"), published, { conditions });
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [url]);
    },
  );

  it("shares one module between dep@latest in the entry and dep@^1.0.0 inside a package", async () => {
    const dep = `${unpkgBase}/dep@1.4.0/index.js`;
    const importer = `${unpkgBase}/a@1.0.0/index.js`;
    serve([
      // The range allows the version that dep@latest gave the build, so it costs no request.
      latestDep(),
      cdnBody(dep, "export const token = {};"),
      cdnManifest(`${unpkgBase}/a@1.0.0/package.json`, {
        name: "a",
        version: "1.0.0",
        main: "./index.js",
        dependencies: { dep: "^1.0.0" },
      }),
      cdnBody(importer, 'export { token } from "dep";'),
    ]);
    const result = await buildCdnCase(sameToken("dep", "a@1.0.0"), published);
    expect(valueOf(result)).toBe(true);
    expectCdnInputs(result, [dep, importer]);
  });

  it("applies the package's browser map to the files of the package", async () => {
    const dep = `${unpkgBase}/dep@1.4.0`;
    serve([
      latestDep({ main: "./index.js", browser: { "./lib/node.js": "./lib/browser.js" } }),
      cdnBody(`${dep}/index.js`, forward("require", "./lib/node.js")),
      cdnBody(`${dep}/lib/browser.js`, leaf("require", "browser")),
    ]);
    const result = await buildCdnCase(entrySource("require", "dep"), published);
    expect(valueOf(result)).toBe("browser");
    expectCdnInputs(result, [`${dep}/index.js`, `${dep}/lib/browser.js`]);
  });

  it("resolves a #name import in a file of the package", async () => {
    const dep = `${unpkgBase}/dep@1.4.0`;
    serve([
      latestDep({ imports: { "#impl": "./src/impl.js" } }),
      cdnBody(`${dep}/index.js`, forward("import", "#impl")),
      cdnBody(`${dep}/src/impl.js`, leaf("import", 42)),
    ]);
    const result = await buildCdnCase(entrySource("import", "dep/index.js"), published);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${dep}/index.js`, `${dep}/src/impl.js`]);
  });

  it("keeps the requested version in the URL and warns when the manifest reports no version", async () => {
    const moving = `${unpkgBase}/dep@latest`;
    serve([
      cdnManifest(`${moving}/package.json`, { name: "dep", main: "./index.js" }),
      cdnBody(`${moving}/index.js`, leaf("import", 42)),
    ]);
    const result = await buildCdnCaseWithWarnings(entrySource("import", "dep"), published);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${moving}/index.js`]);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining("Could not read the exact version of dep@latest from UNPKG"),
    ]);
  });
});

describe("non-JavaScript subpaths on jsDelivr in auto mode", () => {
  const jsdelivr: Options = { cdn: "jsdelivr" };
  const exact = `${jsdelivrBase}/pkg@1.2.3`;
  const stylesheet = ".fixture { color: red; }";
  const latestPkg = () => movingManifest(jsdelivrBase, "pkg", "latest", "1.2.3");

  // A "/+esm" request for either file has no route, so the ledger would reject it.
  it.each([
    { file: "style.css", body: stylesheet, loader: { ".css": "text" } },
    { file: "data.json", body: '{"answer":42}', loader: undefined },
  ] as const)("requests the published file for an import of pkg/$file", async (assetCase) => {
    const { file, body, loader } = assetCase;
    serve([latestPkg(), cdnBody(`${exact}/${file}`, body)]);
    const result = await buildCdnCase(
      `import value from "pkg/${file}";
       export const actual = JSON.stringify(value);`,
      jsdelivr,
      { loader },
    );
    expect(valueOf(result)).toBe(file.endsWith(".json") ? body : JSON.stringify(body));
    expectCdnInputs(result, [`${exact}/${file}`]);
  });

  it("bundles pkg/style.css with the default CSS loader from the published file", async () => {
    serve([latestPkg(), cdnBody(`${exact}/style.css`, stylesheet)]);
    const result = await buildCdnCase('import "pkg/style.css";', jsdelivr, { outdir: "out" });
    expect(cssOutput(result)).toMatch(/\.fixture\s*\{/u);
    expectCdnInputs(result, [`${exact}/style.css`]);
  });

  it("still requests the jsDelivr build for pkg/feature.js", async () => {
    const built = `${exact}/feature.js/+esm`;
    serve([latestPkg(), cdnBody(built, leaf("import", 42))]);
    const result = await buildCdnCase(entrySource("import", "pkg/feature.js"), jsdelivr);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [built]);
  });

  it("requests the published file for @import in a CSS entry point", async () => {
    const source = '@import "pkg/style.css";';
    serve([latestPkg(), cdnBody(`${exact}/style.css`, stylesheet)]);
    // esbuild resolves an @import with the kind "import-rule".
    const result = await buildCdnCase(source, jsdelivr, {
      stdin: { contents: source, loader: "css" },
      outdir: "out",
    });
    expect(cssOutput(result)).toMatch(/\.fixture\s*\{/u);
    expectCdnInputs(result, [`${exact}/style.css`]);
  });
});

describe("version pin on jsDelivr", () => {
  it("reports no warning when the manifest gives the exact version", async () => {
    const built = `${jsdelivrBase}/pkg@2.0.0-beta.3/+esm`;
    serve([
      movingManifest(jsdelivrBase, "pkg", "next", "2.0.0-beta.3"),
      cdnBody(built, leaf("import", 42)),
    ]);
    const result = await buildCdnCaseWithWarnings(entrySource("import", "pkg@next"), {
      cdn: "jsdelivr",
    });
    expect(result.warnings).toEqual([]);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [built]);
  });
});

describe("a relative import that leaves the package root", () => {
  // pkg declares dep@^1.0.0. The file of `other` is not pkg's, so that range must not be requested.
  it.each([
    { rule: "latest", versions: undefined, requested: "latest", exact: "5.0.0" },
    { rule: "the versions pin", versions: { dep: "3.0.0" }, requested: "3.0.0", exact: "3.0.0" },
  ])(
    "loads ../other@2.0.0/index.js and resolves its bare import at $rule",
    async ({ versions, requested, exact }) => {
      const other = `${unpkgBase}/other@2.0.0/index.js`;
      const dep = `${unpkgBase}/dep@${exact}/index.js`;
      serve([
        ...packageRoutes(
          unpkgBase,
          "pkg@1.0.0",
          { "index.js": forward("import", "../other@2.0.0/index.js") },
          { main: "./index.js", dependencies: { dep: "^1.0.0" } },
        ),
        cdnBody(other, forward("import", "dep")),
        movingManifest(unpkgBase, "dep", requested, exact),
        cdnBody(dep, leaf("import", exact)),
      ]);
      const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), {
        ...unpkg,
        versions,
      });
      expect(valueOf(result)).toBe(exact);
      expectCdnInputs(result, [`${unpkgBase}/pkg@1.0.0/index.js`, other, dep]);
    },
  );
});

describe("module IDs are normalised URLs", () => {
  it("shares one esm.sh module between an app import of dep@^1 and a provider import of /dep@^1", async () => {
    // Every esm.sh build URL names a target; es2022 is the default for a browser build.
    const dep = `${esmBase}/dep@1.4.0?target=es2022`;
    const library = `${esmBase}/library@1.0.0?target=es2022`;
    serve([
      // The range is read once. `new URL` encodes "^" the way the plugin's request does.
      movingManifest(esmBase, "dep", "^1", "1.4.0"),
      cdnBody(dep, "export const token = {};"),
      cdnBody(library, 'export { token } from "/dep@^1";'),
    ]);
    const result = await buildCdnCase(sameToken("dep@^1", "library@1.0.0"), { cdn: "esm" });
    expect(valueOf(result)).toBe(true);
    expectCdnInputs(result, [dep, library]);
  });

  it.each([
    {
      form: ".. segments",
      written: `${unpkgBase}/pkg@1.0.0/lib/../shared.js`,
      normalised: `${unpkgBase}/pkg@1.0.0/shared.js`,
    },
    {
      form: "an unencoded ^",
      written: `${unpkgBase}/pkg@^1/shared.js`,
      normalised: new URL(`${unpkgBase}/pkg@^1/shared.js`).href,
    },
  ])(
    "gives an explicit URL written with $form the ID of its normalised form",
    async ({ written, normalised }) => {
      serve([cdnBody(normalised, "export const token = {};")]);
      const result = await buildCdnCase(sameToken(written, normalised), unpkg);
      expect(valueOf(result)).toBe(true);
      expectCdnInputs(result, [normalised]);
    },
  );
});

describe("a package specifier with a trailing slash", () => {
  it("resolves pkg/ to the main entry, as the same module as pkg", async () => {
    const main = `${unpkgBase}/pkg@1.0.0/lib/main.js`;
    serve([
      movingManifest(unpkgBase, "pkg", "latest", "1.0.0", { main: "./lib/main.js" }),
      cdnBody(main, "export const token = {};"),
    ]);
    const result = await buildCdnCase(sameToken("pkg", "pkg/"), unpkg);
    expect(valueOf(result)).toBe(true);
    expectCdnInputs(result, [main]);
  });

  it("resolves require(dep/) inside a package to dep's main entry at the declared range", async () => {
    const main = `${unpkgBase}/dep@2.3.0/lib/main.js`;
    serve([
      ...packageRoutes(
        unpkgBase,
        "parent@1.0.0",
        { "index.js": forward("require", "dep/") },
        { main: "./index.js", dependencies: { dep: "^2.0.0" } },
      ),
      movingManifest(unpkgBase, "dep", "^2.0.0", "2.3.0", { main: "./lib/main.js" }),
      cdnBody(main, leaf("require", 42)),
    ]);
    const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), unpkg);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${unpkgBase}/parent@1.0.0/index.js`, main]);
  });
});

describe('a manifest with "exports": null', () => {
  const root = `${unpkgBase}/pkg@1.0.0`;
  // No extensions: an entry from the legacy fields is probed, an exports target is not.
  const fields = { exports: null, module: "./module", main: "./main" };

  it.each([
    { kind: "import", file: "module.js" },
    { kind: "require", file: "main.js" },
  ] as const)("falls back to $file for $kind, as Node does", async ({ kind, file }) => {
    serve([...packageRoutes(unpkgBase, "pkg@1.0.0", { [file]: leaf(kind, file) }, fields)]);
    const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0"), unpkg);
    expect(valueOf(result)).toBe(file);
    expectCdnInputs(result, [`${root}/${file}`]);
  });
});

describe("a subpath that is a directory with its own package.json", () => {
  const root = `${unpkgBase}/pkg@1.0.0`;
  const operators = `${root}/operators`;
  const missingManifest: Route = {
    url: `${operators}/package.json`,
    response: () => new HttpResponse(null, { status: 404 }),
  };

  // The rxjs/operators layout: the entry paths lead out of the directory.
  it.each([
    { kind: "import", field: "module", file: "esm/operators/index.js" },
    { kind: "require", field: "main", file: "cjs/operators/index.js" },
  ] as const)(
    "loads the $field entry of operators/package.json for $kind of pkg/operators",
    async ({ kind, file }) => {
      serve([
        ...packageRoutes(unpkgBase, "pkg@1.0.0", { [file]: leaf(kind, file) }),
        ...misses(operators, FILE_FORMS[kind]),
        cdnManifest(`${operators}/package.json`, {
          module: "../esm/operators/index.js",
          main: "../cjs/operators/index.js",
        }),
      ]);
      const result = await buildCdnCase(entrySource(kind, "pkg@1.0.0/operators"), unpkg);
      expect(valueOf(result)).toBe(file);
      expectCdnInputs(result, [`${root}/${file}`]);
    },
  );

  it("resolves an entry inside the directory relative to that directory", async () => {
    // The date-fns/addDays layout.
    serve([
      ...packageRoutes(unpkgBase, "pkg@1.0.0", { "addDays/index.js": leaf("require", 42) }),
      ...misses(`${root}/addDays`, FILE_FORMS.require),
      cdnManifest(`${root}/addDays/package.json`, { main: "./index.js" }),
    ]);
    const result = await buildCdnCase(entrySource("require", "pkg@1.0.0/addDays"), unpkg);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${root}/addDays/index.js`]);
  });

  it("probes the index forms when operators/package.json does not exist", async () => {
    serve([
      ...packageRoutes(unpkgBase, "pkg@1.0.0", { "operators/index.mjs": leaf("import", 42) }),
      ...misses(operators, FILE_FORMS.import),
      missingManifest,
      missing(`${operators}/index.js`),
    ]);
    const result = await buildCdnCase(entrySource("import", "pkg@1.0.0/operators"), unpkg);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${operators}/index.mjs`]);
  });

  it('does not request source/package.json for a package with "main": "source"', async () => {
    serve([
      ...packageRoutes(
        unpkgBase,
        "pkg@1.0.0",
        { "source/index.js": leaf("import", 42) },
        { main: "source" },
      ),
      ...misses(`${root}/source`, FILE_FORMS.import),
    ]);
    const result = await buildCdnCase(entrySource("import", "pkg@1.0.0"), unpkg);
    expect(valueOf(result)).toBe(42);
    expectCdnInputs(result, [`${root}/source/index.js`]);
  });
});

describe("packages named like Object.prototype members", () => {
  // A lookup on a plain object would find Object.prototype.constructor and put its source in a URL.
  function expectNoFunctionText(result: BuildResult) {
    expect(cdnInputs(result).join("\n")).not.toMatch(/function|native code/u);
  }

  it.each([
    {
      provider: "UNPKG",
      options: unpkg,
      routes: [movingManifest(unpkgBase, "constructor", "latest", "1.0.0")],
      file: `${unpkgBase}/constructor@1.0.0/index.js`,
    },
    {
      provider: "esm.sh",
      options: { cdn: "esm" },
      routes: [movingManifest(esmBase, "constructor", "latest", "1.0.0")],
      file: `${esmBase}/constructor@1.0.0?target=es2022`,
    },
  ] satisfies { provider: string; options: Options; routes: Route[]; file: string }[])(
    "resolves an import of constructor as a package at latest on $provider",
    async ({ options, routes, file }) => {
      serve([...routes, cdnBody(file, leaf("import", 42))]);
      const result = await buildCdnCase(entrySource("import", "constructor"), options);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [file]);
      expectNoFunctionText(result);
    },
  );

  const declaredCases: { rule: string; dependencies: Record<string, string>; requested: string }[] =
    [
      { rule: "latest when undeclared", dependencies: {}, requested: "latest" },
      { rule: "its declared range", dependencies: { toString: "^1.0.0" }, requested: "^1.0.0" },
    ];

  it.each(declaredCases)(
    "resolves require(toString) inside a package at $rule",
    async ({ dependencies, requested }) => {
      const dep = `${unpkgBase}/toString@1.2.0/index.js`;
      serve([
        ...packageRoutes(
          unpkgBase,
          "parent@1.0.0",
          { "index.js": forward("require", "toString") },
          // The browser map makes the plugin look the name up in a second manifest object.
          { main: "./index.js", dependencies, browser: { "./node.js": "./browser.js" } },
        ),
        movingManifest(unpkgBase, "toString", requested, "1.2.0"),
        cdnBody(dep, leaf("require", 42)),
      ]);
      const result = await buildCdnCase(entrySource("require", "parent@1.0.0"), unpkg);
      expect(valueOf(result)).toBe(42);
      expectCdnInputs(result, [`${unpkgBase}/parent@1.0.0/index.js`, dep]);
      expectNoFunctionText(result);
    },
  );
});

describe("esbuild external patterns", () => {
  const root = `${unpkgBase}/pkg@1.0.0`;
  const scoped = { path: "@scope/thing", kind: "import-statement", external: true };

  it('keeps @scope/thing in the user\'s entry external for external: ["@scope/*"]', async () => {
    const result = await buildCdnCase('export { thing } from "@scope/thing";', unpkg, {
      format: "esm",
      external: ["@scope/*"],
    });
    expectCdnInputs(result, []);
    expect(outputImports(result)).toEqual([scoped]);
  });

  it('keeps @scope/thing inside a CDN module external for external: ["@scope/*"]', async () => {
    serve(
      packageRoutes(unpkgBase, "pkg@1.0.0", {
        "index.js": 'export { thing } from "@scope/thing";',
      }),
    );
    const result = await buildCdnCase('export { thing } from "pkg@1.0.0";', unpkg, {
      format: "esm",
      external: ["@scope/*"],
    });
    expectCdnInputs(result, [`${root}/index.js`]);
    expect(outputImports(result)).toEqual([scoped]);
  });

  it('keeps ./logo.png inside a CDN module external for external: ["*.png"]', async () => {
    serve(
      packageRoutes(unpkgBase, "pkg@1.0.0", {
        "index.js": 'export { default as logo } from "./logo.png";',
      }),
    );
    const result = await buildCdnCase('export { logo } from "pkg@1.0.0";', unpkg, {
      format: "esm",
      external: ["*.png"],
    });
    expectCdnInputs(result, [`${root}/index.js`]);
    expect(outputImports(result)).toEqual([
      { path: "./logo.png", kind: "import-statement", external: true },
    ]);
  });
});
