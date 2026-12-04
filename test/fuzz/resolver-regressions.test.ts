import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import {
  buildCdnCase,
  buildCdnCaseWithWarnings,
  readCdnCaseValue,
} from "../offline/build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "../offline/cdn-http";

// The smallest case of each plugin bug that the resolver properties found, kept after the fix.
// Each test states what the README says. While a bug is open, its test is marked `it.fails`
// and `known-findings.ts` names the step around it. When the bug is fixed, the mark and the
// step go, and the test stays.
//
// The request ledger is strict: a route that is requested more or less often than it is served
// fails the test, and so does a request that no route serves.
const serve = useCdnHttp();
const root = "https://unpkg.com";
const missing = (url: string) => ({ url, response: () => new HttpResponse(null, { status: 404 }) });

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

// Finding "range-pin-major". README, "How imports resolve": for a package's regular dependency
// a pin "applies when the declared range allows the pin's major version", and "a package that
// needs another major version [...] gets that version as well, with a warning". A pin that is
// a range or a tag skips that test: `pinSatisfiesRequest` in src/package-versions.ts returns
// true for every pin that is not exact, and `resolveBareCdnImport` in
// src/npm-package-resolver.ts does not select the exact version of the pin first, as
// `resolveBuiltPackageUrlImport` does for a URL in a CDN build. So `lib`, which declares
// `dep@^1.0.0`, gets dep 2 with no warning.
it("keeps the declared range of a dependency that a range pin of another major version excludes", async () => {
  try {
    serve([
      cdnManifest(`${root}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
        dependencies: { dep: "^1.0.0" },
      }),
      cdnBody(`${root}/lib@1.0.0/index.js`, 'export { version as actual } from "dep";'),
      // The plugin asks what the pin means, to compare its major version with the range. This
      // dep 2 exports no entry, so a build that gives it to `lib` fails without a request.
      cdnManifest(`${root}/dep@%5E2.0.0/package.json`, {
        name: "dep",
        version: "2.3.0",
        exports: { "./other": "./other.js" },
      }),
      cdnManifest(`${root}/dep@%5E1.0.0/package.json`, {
        name: "dep",
        version: "1.4.0",
        main: "./index.js",
      }),
      cdnBody(`${root}/dep@1.4.0/index.js`, 'export const version = "1.4.0";'),
    ]);
    const result = await buildCdnCaseWithWarnings('export { actual } from "lib@1.0.0";', {
      cdn: "unpkg",
      versions: { dep: "^2.0.0" },
    });
    expect(valueOf(result)).toBe("1.4.0");
    expect(result.warnings.map(({ text }) => text)).toEqual([
      '"versions" pins dep to ^2.0.0, but lib depends on dep@^1.0.0. The bundle contains that version for it as well.',
    ]);
  } finally {
    serve.verify();
  }
});

// Finding "dotted-node-import". README, "How imports resolve", step 5: "If an import omits the
// extension [...] it requests the candidates on the same host in order and uses the first file
// that exists." `./env.node` omits `.js`: the file is `env.node.js`. `findPublishedFile` in
// src/published-file-probe.ts takes `.node` for the extension of the file, because `.node` is
// in ASSET_FILE_EXTENSIONS, and requests the path as written. Node.js and esbuild load
// `env.node.js`. The same holds for a name that ends in `.json`, `.css`, or another extension
// of that list.
it("finds a file whose name ends in .node.js when the import omits .js", async () => {
  try {
    serve([
      cdnManifest(`${root}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(`${root}/lib@1.0.0/index.js`, 'export { actual } from "./env.node";'),
      // Node.js looks for the file as written first.
      missing(`${root}/lib@1.0.0/env.node`),
      cdnBody(`${root}/lib@1.0.0/env.node.js`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib@1.0.0";',
      { cdn: "unpkg" },
      { platform: "node" },
    );
    expect(valueOf(result)).toBe(42);
  } finally {
    serve.verify();
  }
});

// Finding "probe-refetches-loaded-file". README, "How imports resolve", step 5: the file that
// a search for an omitted extension finds "is downloaded once: the load step reuses the
// response". That holds when the search comes first. Here `index.js` imports `./core.js` with
// its extension, so the loader downloads it, and then `second.js` imports `./core`: the
// search in src/published-file-probe.ts knows only its own requests (`candidateRequests`), and
// downloads `core.js` a second time.
it("downloads a file once when it is imported with and without its extension", async () => {
  try {
    serve([
      cdnManifest(`${root}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(
        `${root}/lib@1.0.0/index.js`,
        'import { value } from "./core.js"; import { again } from "./second.js"; export const actual = value + again;',
      ),
      cdnBody(`${root}/lib@1.0.0/second.js`, 'export { value as again } from "./core";'),
      cdnBody(`${root}/lib@1.0.0/core.js`, "export const value = 21;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib@1.0.0";', { cdn: "unpkg" });
    expect(valueOf(result)).toBe(42);
  } finally {
    serve.verify();
  }
});

// Finding "directory-manifest-twice". README, "Options": for published files "the plugin makes
// one request for each file". The `package.json` of a subdirectory, as `rxjs/operators` has
// one, is requested once for an `import` of the subpath and once more for a `require()` of it:
// `readDirectoryPackageEntry` in src/published-package-resolver.ts fetches it on each call,
// and the probe keeps one answer for each kind of import.
it("requests the package.json of a subdirectory once for an import and a require() of it", async () => {
  try {
    serve([
      cdnManifest(`${root}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
      }),
      ...[".js", ".mjs", ".json", ".node", ".cjs"].map((extension) =>
        missing(`${root}/lib@1.0.0/feature${extension}`),
      ),
      cdnManifest(`${root}/lib@1.0.0/feature/package.json`, { main: "./main.js" }),
      cdnBody(`${root}/lib@1.0.0/feature/main.js`, "exports.value = 21;"),
    ]);
    const result = await buildCdnCase(
      'import { value } from "lib@1.0.0/feature"; export const actual = value + require("lib@1.0.0/feature").value;',
      { cdn: "unpkg" },
      { platform: "node" },
    );
    expect(valueOf(result)).toBe(42);
  } finally {
    serve.verify();
  }
});

// Finding "hash-import-error-names-nothing". When a CDN answers a tag with a `package.json`
// that has no exact version, the plugin keeps the tag in the URL (README, "Versions") and
// forgets the root of the package, so a `#name` import in its files cannot be resolved. The
// error in src/cdn-module-import-resolver.ts then says "Cannot resolve #internal: its importer
// is not a file of an npm package." It names neither the package nor the importing file, so
// the user cannot tell which of the packages in the build it is about.
it("names the importing file when a #name import cannot be resolved", async () => {
  let failure: { errors: { text: string }[] } | undefined;
  try {
    serve([
      cdnManifest(`${root}/lib@latest/package.json`, {
        name: "lib",
        main: "./index.js",
        imports: { "#internal": "./internal.js" },
      }),
      cdnBody(`${root}/lib@latest/index.js`, 'export { actual } from "#internal";'),
    ]);
    await buildCdnCaseWithWarnings('export { actual } from "lib";', { cdn: "unpkg" }).catch(
      (error: { errors: { text: string }[] }) => {
        failure = error;
      },
    );
  } finally {
    serve.verify();
  }
  expect(failure?.errors.map(({ text }) => text).join("\n")).toMatch(/lib@latest/u);
});

// Finding "build-file-beside-published-files". esm.sh's build of `lib` names `dep` by a build
// file path, as its build of `react-dom` names React. The plugin uses that path as written.
//
// Since a require() of a shared package gets the CommonJS view of the build that an import
// gets, the first form of the finding is gone: a require() of `dep` in a file of the user gets
// the esm.sh package URL, which re-exports the same build file. One copy, and no report.
const esmShLibThatNamesDepByPath = [
  cdnBody("https://esm.sh/lib@1.0.0?target=es2022", 'export * from "/lib@1.0.0/es2022/lib.mjs";'),
  cdnBody(
    "https://esm.sh/lib@1.0.0/es2022/lib.mjs",
    'export { state as fromBuild } from "/dep@1.0.0/es2022/dep.mjs";',
  ),
  cdnBody("https://esm.sh/dep@1.0.0/es2022/dep.mjs", "export const state = {};"),
];

it("gives a require() of a package that a build names by path the same build file", async () => {
  try {
    serve([
      ...esmShLibThatNamesDepByPath,
      cdnBody(
        "https://esm.sh/dep@1.0.0?target=es2022",
        'export * from "/dep@1.0.0/es2022/dep.mjs";',
      ),
    ]);
    const result = await buildCdnCaseWithWarnings(
      'import { fromBuild } from "lib@1.0.0"; export const actual = fromBuild === require("dep@1.0.0").state;',
      { cdn: "esm" },
    );
    expect(valueOf(result)).toBe(true);
    expect(result.warnings).toEqual([]);
  } finally {
    serve.verify();
  }
});

// The second form remains. README, "How imports resolve": settings of a package do not reach a
// file that a CDN build names by path, and the plugin reports the second copy that follows.
// With `packages: { dep: { mode: "published" } }` the require() loads published files of
// `dep`, and the build of `lib` still holds dep's build file. `recordFileThatCdnBuildNames` in
// src/cdn-module-import-resolver.ts recorded the version and the build of that file, but not
// that `dep` is in the bundle as a CDN build, so no report said so.
it("reports a package that a build names by path and that published files of it join", async () => {
  try {
    serve([
      ...esmShLibThatNamesDepByPath,
      cdnManifest("https://esm.sh/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://esm.sh/dep@1.0.0/index.js?raw=true", "exports.state = {};"),
    ]);
    const result = await buildCdnCaseWithWarnings(
      'import { fromBuild } from "lib@1.0.0"; export const actual = fromBuild === require("dep@1.0.0").state;',
      { cdn: "esm", packages: { dep: { mode: "published" } } },
    );
    // The bundle holds two copies of dep, so the two states are two objects.
    expect(valueOf(result)).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.text).toMatch(
      /^Two modes of one package are in the bundle: dep@1\.0\.0 as a CDN build, which lib@1\.0\.0 imports, and as published files, which <stdin> requires\./u,
    );
    expect(result.warnings[0]?.text).toContain(
      'The CDN build of lib names its file of dep by path. To load the published files everywhere, add packages: { "dep": { mode: "published" }, "lib": { mode: "published" } } to the plugin options.',
    );
  } finally {
    serve.verify();
  }
});
