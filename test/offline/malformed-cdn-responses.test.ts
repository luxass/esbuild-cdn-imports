import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { isExactNpmVersion } from "../../src/core/versions/package-versions";
import { buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors, readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// What a malformed response does to a build.
//
// No response in this file crashes the process, hangs the build, or leaves a promise that
// rejects with no handler. Vitest fails a run for such a promise, so each test here also proves
// that. Before the checks in `src/core/packages/package-manifest.ts` and `src/core/versions/package-versions.ts`,
// three responses made a `TypeError` leave a hook, and esbuild reported it with the stack and
// the file paths of the plugin. Now a `package.json` that is not a JSON object is an error
// that names the package and the URL, and a version that semver does not accept is not taken
// for an exact version.
//
// A response that never ends is in `limits-option.test.ts`, and a redirect loop is in
// `network-option.test.ts`.
const serve = useCdnHttp();
const root = "https://unpkg.com/dep@1.0.0";
const unpkg = { cdn: "unpkg", versions: { dep: "1.0.0" } } as const;

describe("a package.json that is not a JSON object", () => {
  it.each([
    ["null", () => HttpResponse.json(null), "holds null, not a JSON object"],
    ["an array", () => HttpResponse.json([1, 2, 3]), "holds an array, not a JSON object"],
    ["a string", () => HttpResponse.json("not a manifest"), "holds a string, not a JSON object"],
    ["a number", () => HttpResponse.json(42), "holds a number, not a JSON object"],
    ["true", () => HttpResponse.json(true), "holds a boolean, not a JSON object"],
    ["text that is not JSON", () => HttpResponse.text("{ not json"), "does not hold JSON"],
    [
      "bytes that are not UTF-8",
      () => new HttpResponse(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])),
      "does not hold JSON",
    ],
    ["an empty body", () => new HttpResponse(null), "does not hold JSON"],
  ])(
    "fails the import for %s, and names the package and the URL",
    async (_label, response, reason) => {
      // No route serves a file of the package: the plugin requests nothing after this answer.
      serve([{ url: `${root}/package.json`, response }]);

      const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "dep";', unpkg));

      expect(errors.map((error) => error.text)).toEqual([
        `Cannot read the package.json of dep@1.0.0: ${root}/package.json ${reason}.`,
      ]);
      // The error is on the import and has no stack: it names no file of the plugin.
      expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
      expect(errors[0]?.notes).toEqual([]);
    },
  );

  it("fails the import in the same way when the package.json answers a tag, for a CDN build too", async () => {
    serve([
      { url: "https://esm.sh/dep@latest/package.json", response: () => HttpResponse.json(null) },
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', { cdn: "esm" }),
    );

    expect(texts).toEqual([
      "Cannot read the package.json of dep@latest: https://esm.sh/dep@latest/package.json holds null, not a JSON object.",
    ]);
  });

  it("still warns and requests the package URL as written when the package.json does not exist", async () => {
    // A request that got no file is not a malformed answer. This is the behaviour of before.
    serve([
      {
        url: `${root}/package.json`,
        response: () => new HttpResponse("Not found", { status: 404 }),
      },
      cdnBody(root, "export const actual = 42;"),
    ]);

    const result = await buildCdnCaseWithWarnings('export { actual } from "dep";', unpkg);

    expect(result.warnings.map((warning) => warning.text)).toEqual([
      `Could not read package.json of dep@1.0.0 (Failed to fetch package.json for dep@1.0.0: 404). The plugin requests ${root} as written, without the package's entry fields or dependency versions.`,
    ]);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("takes a nested package.json that is not a JSON object for a directory without one", async () => {
    serve([
      cdnManifest(`${root}/package.json`, { name: "dep", version: "1.0.0", main: "./index.js" }),
      { url: `${root}/sub.js`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.mjs`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub.json`, response: () => new Response(null, { status: 404 }) },
      { url: `${root}/sub/package.json`, response: () => HttpResponse.json(null) },
      cdnBody(`${root}/sub/index.js`, "export const actual = 42;"),
    ]);

    const result = await buildCdnCaseWithWarnings('export { actual } from "dep/sub";', unpkg);

    expect(result.warnings).toEqual([]);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("a package.json with fields of the wrong type", () => {
  it("warns for a version that is a number too large for JSON, and keeps the tag in the URL", async () => {
    serve([
      {
        url: "https://unpkg.com/dep@latest/package.json",
        response: () =>
          HttpResponse.text('{ "name": "dep", "version": 1e999, "main": "./index.js" }'),
      },
      cdnBody("https://unpkg.com/dep@latest/index.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCaseWithWarnings('export { actual } from "dep";', {
      cdn: "unpkg",
    });

    expect(result.warnings.map((warning) => warning.text)).toEqual([
      'Could not read the exact version of dep@latest from UNPKG. If another module imports dep by its exact version, the bundle will contain two copies. Pin it with the "versions" option.',
    ]);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it.each([
    ["a number", 5],
    ["true", true],
    ["an array of numbers", [1, 2]],
  ])(
    "fails the import with an error of the plugin for exports that is %s",
    async (_label, exports) => {
      serve([cdnManifest(`${root}/package.json`, { name: "dep", version: "1.0.0", exports })]);

      const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "dep";', unpkg));

      expect(errors).toHaveLength(1);
      expect(errors[0]?.text).toMatch(/^Cannot resolve dep: /u);
      expect(errors[0]?.location?.file).toBe("<stdin>");
    },
  );

  it("fails the import with an error of the plugin for exports nested 20,000 levels deep", async () => {
    const depth = 20_000;
    const nested = `${'{"import":'.repeat(depth)}"./index.js"${"}".repeat(depth)}`;
    serve([
      {
        url: `${root}/package.json`,
        response: () => HttpResponse.text(`{"name":"dep","version":"1.0.0","exports":${nested}}`),
      },
    ]);

    const errors = await readBuildErrors(buildCdnCaseWithWarnings('import "dep";', unpkg));

    expect(errors).toHaveLength(1);
    expect(errors[0]?.text).toMatch(
      /^Cannot (?:resolve dep|read the package\.json of dep@1\.0\.0): /u,
    );
    expect(errors[0]?.notes).toEqual([]);
  });

  it("ignores entry fields and dependency maps that are not strings and objects", async () => {
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "dep",
        version: "1.0.0",
        main: 123,
        module: { path: "./x.js" },
        browser: [],
        dependencies: "react",
        peerDependencies: [1],
        optionalDependencies: null,
      }),
      cdnBody(`${root}/index.js`, 'import "other"; export const actual = 42;'),
      cdnManifest("https://unpkg.com/other@latest/package.json", {
        name: "other",
        version: "2.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/other@2.0.0/index.js", ""),
    ]);

    const result = await buildCdnCaseWithWarnings('export { actual } from "dep";', unpkg);

    expect(result.warnings).toEqual([]);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("a version that semver does not accept", () => {
  it.each(["99999999999999999999.0.0", "01.2.3", "1.02.3", "1.2.3-01"])(
    "does not take %s for an exact version",
    (version) => {
      expect(isExactNpmVersion(version)).toBe(false);
    },
  );

  it.each(["1.2.3", "0.0.0", "19.1.0-canary.1", "1.2.3-0", "1.0.0+build.01"])(
    "still takes %s for an exact version",
    (version) => {
      expect(isExactNpmVersion(version)).toBe(true);
    },
  );

  it("asks the CDN what a version with a huge number means, like a tag, and reports no error of semver", async () => {
    // Before, the plugin took the version for exact, compared it with the first version of
    // the package, and semver threw `Invalid major version`.
    const huge = "99999999999999999999.0.0";
    serve([
      cdnBody(
        "https://esm.sh/dep@1.0.0?target=es2022",
        `import "dep@${huge}"; export const actual = 42;`,
      ),
      {
        url: `https://esm.sh/dep@${huge}/package.json`,
        response: () => new HttpResponse(null, { status: 404 }),
      },
      {
        url: `https://esm.sh/dep@${huge}?target=es2022`,
        response: () => new HttpResponse(null, { status: 404 }),
      },
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep@1.0.0";', { cdn: "esm", mode: "cdn-build" }),
    );

    expect(texts).toEqual([`failed to load https://esm.sh/dep@${huge}?target=es2022: 404`]);
  });

  it("keeps the pin as a tag when a CDN answers it with a leading zero", async () => {
    // Before, the plugin compared the answer with the version in the URL of the CDN build, and
    // semver threw `Invalid Version: 01.2.3`.
    serve([
      cdnManifest("https://esm.sh/react@latest/package.json", { name: "react", version: "01.2.3" }),
      cdnBody(
        "https://esm.sh/lib@1.0.0?target=es2022",
        'export * from "/react@18.0.0?target=es2022";',
      ),
      cdnBody("https://esm.sh/react@latest?target=es2022", "export const actual = 42;"),
    ]);

    const result = await buildCdnCaseWithWarnings('export { actual } from "lib@1.0.0";', {
      cdn: "esm",
      versions: { react: "latest" },
    });

    expect(result.warnings.map((warning) => warning.text)).toEqual([
      'Could not read the exact version of react@latest from esm.sh. If another module imports react by its exact version, the bundle will contain two copies. Pin it with the "versions" option.',
    ]);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("a request that fails", () => {
  const url = "https://esm.sh/dep@1.0.0/es2022/dep.mjs";

  it("reports a status that is not OK on the import, with no stack of the plugin", async () => {
    serve([{ url, response: () => new HttpResponse("Not found", { status: 404 }) }]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(errors.map((error) => error.text)).toEqual([`failed to load ${url}: 404`]);
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
  });

  it("reports a connection that fails three times on the import, and keeps the cause as the detail", async () => {
    const failed = { url, response: () => HttpResponse.error() };
    serve([failed, failed, failed]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(errors.map((error) => error.text)).toEqual([`Failed to fetch CDN module ${url}`]);
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
    // The caller of the build can still read why the request failed.
    const detail = errors[0]?.detail as Error;
    expect(detail.message).toBe(`Failed to fetch CDN module ${url}`);
    expect(detail.cause).toBeInstanceOf(Error);
  });

  it("reports a subpath that a CDN build URL cannot hold on the import, with no stack", async () => {
    // cdn-resolve accepts no "." segment in the path of a build URL.
    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings('import "dep/./lib/x.js";', {
        cdn: "esm",
        versions: { dep: "1.0.0" },
      }),
    );

    expect(errors.map((error) => error.text)).toEqual([
      "Could not build an esm.sh URL for dep@1.0.0/./lib/x.js",
    ]);
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
  });
});

describe("a module body", () => {
  it("hands bytes that are not UTF-8 to esbuild, which reports them as a syntax error", async () => {
    const url = "https://esm.sh/dep@1.0.0/es2022/dep.mjs";
    serve([{ url, response: () => new HttpResponse(new Uint8Array([0xff, 0xfe, 0x00, 0x28])) }]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.location?.file).toBe(`cdn-imports:${url}`);
    expect(errors[0]?.pluginName).toBe("");
  });
});
