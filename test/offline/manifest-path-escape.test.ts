import { describe, expect, it } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors, readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// A file that a `package.json` names must be a file of that package.
//
// The plugin joins each target of a `package.json` with the root URL of the package. `../`
// leaves the root. `//host/`, `\\host\`, and a target that is a full URL after its leading `./`
// leave the CDN. Before the check in `src/core/packages/package-entries.ts`, the plugin requested such a URL
// and treated the file as a file of the package. Now each such target is a build error on the
// import, for `exports`, `main`, `module`, `browser` as a string, the `browser` map, `imports`,
// and the entry of a nested `package.json`. Node rejects such a target in `exports` and
// `imports` too.
//
// The strict ledger proves that the plugin requests nothing for the target: no route serves it.
const serve = useCdnHttp();
const root = "https://unpkg.com/pkg@1.0.0";
const unpkg = { cdn: "unpkg", versions: { pkg: "1.0.0" } } as const;

function outsidePackage(file: string): string {
  return `Cannot resolve the file ${JSON.stringify(file)} of pkg: the package.json names a file outside the package. A file of this package is below ${root}/.`;
}

describe("a target that leaves the package root on the same CDN", () => {
  it.each([
    ["exports", { exports: { ".": "./../other@9.9.9/index.js" } }],
    ["main", { main: "../other@9.9.9/index.js" }],
    ["module", { module: "./../other@9.9.9/index.js" }],
    ["the browser field as a string", { browser: "../other@9.9.9/index.js" }],
    [
      "the browser map",
      { main: "./index.js", browser: { "./index.js": "./../other@9.9.9/index.js" } },
    ],
    ["exports with encoded dots", { exports: { ".": "./%2e%2e/other@9.9.9/index.js" } }],
  ])("is a build error on the import for %s", async (_field, fields) => {
    serve([cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", ...fields })]);

    const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "pkg";', unpkg));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.text).toMatch(
      /^Cannot resolve the file "(?:\.\.|%2e%2e)\/other@9\.9\.9\/index\.js" of pkg: the package\.json names a file outside the package\./u,
    );
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
  });

  it("is a build error for an imports target", async () => {
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
        imports: { "#internal": "./../other@9.9.9/index.js" },
      }),
      cdnBody(`${root}/index.js`, 'export { actual } from "#internal";'),
    ]);

    const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "pkg";', unpkg));

    expect(errors.map((error) => error.text)).toEqual([outsidePackage("../other@9.9.9/index.js")]);
    // The import that named the target is the one in the file of the package.
    expect(errors[0]?.location?.file).toBe(`cdn-imports:${root}/index.js`);
  });

  it("is a build error for the entry of a nested package.json", async () => {
    serve([
      cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", main: "./index.js" }),
      { url: `${root}/sub.js`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.mjs`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.json`, response: () => new Response(null, { status: 404 }) },
      cdnManifest(`${root}/sub/package.json`, { main: "../../other@9.9.9/index.js" }),
    ]);

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg/sub";', unpkg));

    expect(texts).toEqual([outsidePackage("../../other@9.9.9/index.js")]);
  });

  it("still lets the entry of a nested package.json name a file above its own directory", async () => {
    // `rxjs/operators/package.json` names `../dist/cjs/operators/index.js`. That file is
    // outside the directory and inside the package.
    serve([
      cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", main: "./index.js" }),
      { url: `${root}/sub.js`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.mjs`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.json`, response: () => new Response(null, { status: 404 }) },
      cdnManifest(`${root}/sub/package.json`, { main: "../dist/sub/index.js" }),
      cdnBody(`${root}/dist/sub/index.js`, "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg/sub";', unpkg);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("still accepts a target with dot segments that stays in the package", async () => {
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "pkg",
        version: "1.0.0",
        exports: { ".": "./lib/../dist/./index.js" },
      }),
      cdnBody(`${root}/dist/index.js`, "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg";', unpkg);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("a target that leaves the CDN host", () => {
  it.each([
    [
      "exports with a protocol-relative path",
      { exports: { ".": ".///other-host.example/x.js" } },
      "//other-host.example/x.js",
    ],
    [
      "exports with backslashes",
      { exports: { ".": "./\\\\other-host.example\\x.js" } },
      "\\\\other-host.example\\x.js",
    ],
    [
      "exports with a full URL",
      { exports: { ".": "./https://other-host.example/x.js" } },
      "https://other-host.example/x.js",
    ],
    [
      "main with a full URL",
      { main: "https://other-host.example/x.js" },
      "https://other-host.example/x.js",
    ],
    [
      "main with backslashes",
      { main: "\\\\other-host.example\\x.js" },
      "\\\\other-host.example\\x.js",
    ],
    [
      "the browser map with a full URL",
      { main: "./index.js", browser: { "./index.js": "./https://other-host.example/x.js" } },
      "https://other-host.example/x.js",
    ],
  ])("is a build error for %s, with each network option", async (_field, fields, file) => {
    serve([cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", ...fields })]);

    // `hosts: "any"` is the default. The target is not a URL import, so the option does not
    // decide it: a file of a package is on the host of the package.
    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', unpkg));

    expect(texts).toEqual([outsidePackage(file)]);
  });

  it("is a build error for an imports target", async () => {
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
        imports: { "#internal": "./https://other-host.example/x.js" },
      }),
      cdnBody(`${root}/index.js`, 'export { actual } from "#internal";'),
    ]);

    const texts = await readBuildErrorTexts(buildCdnCaseWithWarnings('import "pkg";', unpkg));

    expect(texts).toEqual([outsidePackage("https://other-host.example/x.js")]);
  });
});

describe("what a package can still do", () => {
  it("imports another package by its name through the imports field", async () => {
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
        imports: { "#dep": "dep" },
        dependencies: { dep: "2.0.0" },
      }),
      cdnBody(`${root}/index.js`, 'export { actual } from "#dep";'),
      cdnManifest("https://unpkg.com/dep@2.0.0/package.json", {
        name: "dep",
        version: "2.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/dep@2.0.0/index.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg";', unpkg);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("imports a URL in its own code, which the network option decides", async () => {
    // An import of a URL is not a target of a `package.json`. `network.hosts` is the control.
    const manifest = cdnManifest(`${root}/package.json`, {
      name: "pkg",
      version: "1.0.0",
      main: "./index.js",
    });
    const entry = cdnBody(
      `${root}/index.js`,
      'export { actual } from "https://other-host.example/x.js";',
    );
    serve([
      manifest,
      entry,
      cdnBody("https://other-host.example/x.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "pkg";', unpkg);

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);

    serve([manifest, entry]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "pkg";', { ...unpkg, network: { hosts: "cdn" } }),
    );

    expect(texts).toEqual([
      'Refused to request https://other-host.example/x.js: the "network.hosts" option does not allow the host other-host.example. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.',
    ]);
  });
});
