import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  canKeepCdnResponse,
  createCdnResponseCache,
  resolveCdnResponseCacheSettings,
  createCdnResponseDiskCache,
} from "#core/network/cache";
import type { CdnResponse } from "#core/network/fetch";
import { createCdnFetcher } from "#core/network/fetch";
import { resolveRequestLimits } from "#core/network/limits";
import { resolveNetworkPolicy } from "#core/network/policy";
import { resolveCdnImportsOptions } from "#core/options";
import type { BuildOptions } from "esbuild";
import { context, build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import {
  readCdnCaseValue,
  useTemporaryDirectory,
  readBuildValue,
  buildErrors,
} from "./build-cdn-case";
import { cdnBody, cdnManifest, cdnMissing, useCdnHttp } from "./cdn-http";
import {
  unpkg,
  syntheticCdnModes,
  syntheticManifest,
  syntheticPackage,
} from "./synthetic-cdn-packages";

const serve = useCdnHttp();

function response(url: string, fields: Partial<CdnResponse> = {}): CdnResponse {
  return {
    status: 200,
    ok: true,
    url,
    contentType: "text/javascript",
    contents: new TextEncoder().encode("export const actual = 42;"),
    cacheControl: null,
    ...fields,
  };
}

/** The stub that jsDelivr serves with status 200 for a build that it could not make. */
const jsdelivrStub = `/**
 * Failed to bundle using Rollup v4.62.2 and esbuild v0.28.1: Unexpected token.
 * If you believe this to be an issue with jsDelivr, and not with the package itself, please open an issue at https://github.com/jsdelivr/jsdelivr
 */

 throw new Error("Failed to bundle using Rollup v4.62.2 and esbuild v0.28.1: Unexpected token.");`;

describe("which answers the response cache keeps", () => {
  it.each([
    ["an esm.sh build", "https://esm.sh/pkg@1.0.0?target=es2022"],
    ["an esm.sh build file", "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs"],
    ["an esm.sh published file", "https://esm.sh/pkg@1.0.0/index.js?raw=true"],
    ["an esm.sh package.json", "https://esm.sh/pkg@1.0.0/package.json"],
    ["a jsDelivr build", "https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm"],
    ["a jsDelivr published file", "https://cdn.jsdelivr.net/npm/pkg@1.0.0/index.js"],
    ["an UNPKG published file", "https://unpkg.com/pkg@1.0.0/index.js"],
    ["an esm.unpkg.com build", "https://esm.unpkg.com/pkg@1.0.0"],
    ["a scoped package", "https://unpkg.com/@scope/pkg@1.0.0/index.js"],
    ["a prerelease", "https://cdn.jsdelivr.net/npm/pkg@2.0.0-beta.1/+esm"],
  ])("keeps %s of an exact version", (_name, url) => {
    expect(canKeepCdnResponse(new URL(url), response(url))).toBe(true);
  });

  it.each([
    ["a tag", "https://unpkg.com/pkg@latest/package.json"],
    ["a range", "https://unpkg.com/pkg@%5E1.0.0/package.json"],
    ["a major version", "https://cdn.jsdelivr.net/npm/pkg@1/+esm"],
    ["an esm.sh stub with a range", "https://esm.sh/pkg@%5E1.0.0?target=es2022"],
    ["an esm.sh URL with no version", "https://esm.sh/react-dom?target=es2022"],
    ["a jsDelivr URL with no version", "https://cdn.jsdelivr.net/npm/react-dom/+esm"],
    ["a URL on a host that is no CDN", "https://example.test/lib.js"],
  ])("does not keep %s", (_name, url) => {
    expect(canKeepCdnResponse(new URL(url), response(url))).toBe(false);
  });

  it("keeps an answer that its cache-control header calls immutable, on any host", () => {
    const url = "https://example.test/lib.js";
    const immutable = response(url, { cacheControl: "public, max-age=31536000, immutable" });
    expect(canKeepCdnResponse(new URL(url), immutable)).toBe(true);
  });

  it.each([
    ["a 404", { status: 404, ok: false }],
    ["a 500", { status: 500, ok: false }],
    ["a 403", { status: 403, ok: false }],
    ["an answer with cache-control: no-store", { cacheControl: "no-store" }],
    ["an immutable answer with no-store", { cacheControl: "immutable, no-store" }],
  ] as const)("does not keep %s for an exact version", (_name, fields) => {
    const url = "https://unpkg.com/pkg@1.0.0/index.js";
    expect(canKeepCdnResponse(new URL(url), response(url, fields))).toBe(false);
  });

  it("does not keep jsDelivr's stub for a build that failed, although its status is 200", () => {
    const url = "https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm";
    const stub = response(url, { contents: new TextEncoder().encode(jsdelivrStub) });
    expect(canKeepCdnResponse(new URL(url), stub)).toBe(false);
  });
});

describe("the cache option", () => {
  it("keeps answers in memory by default, and nothing on disk", () => {
    expect(resolveCdnImportsOptions().cache).toEqual({ memory: true, offline: false });
  });

  it.each([
    [false, { memory: false, offline: false }],
    [true, { memory: true, disk: { dir: undefined }, offline: false }],
    [".cache/cdn", { memory: true, disk: { dir: ".cache/cdn" }, offline: false }],
    [{}, { memory: true, disk: { dir: undefined }, offline: false }],
    [
      { dir: "c", offline: true },
      { memory: true, disk: { dir: "c" }, offline: true },
    ],
  ] as const)("reads %j", (cache, expected) => {
    expect(resolveCdnResponseCacheSettings(cache)).toEqual(expected);
  });

  it.each([
    [1, 'Unknown cache setting in the "cache" option: 1.'],
    ["", 'Unknown cache setting in the "cache" option: "".'],
    [[], 'Unknown cache setting in the "cache" option: [].'],
    [
      { directory: "c" },
      'Unknown key in the "cache" option: "directory". Use one of "dir", "offline".',
    ],
    [{ dir: 3 }, 'Unknown directory in the "cache.dir" option: 3.'],
    [{ dir: "" }, 'Unknown directory in the "cache.dir" option: "".'],
    [{ offline: "yes" }, 'Unknown offline setting in the "cache.offline" option: "yes".'],
  ])("refuses %j", (cache, message) => {
    expect(() => CDNImports({ cache } as unknown as Options)).toThrow(message);
  });
});

describe("the fetcher with the memory cache", () => {
  function createFetcher() {
    const cache = createCdnResponseCache(
      resolveCdnResponseCacheSettings(undefined),
      process.cwd(),
      () => {},
    );
    return createCdnFetcher(
      resolveNetworkPolicy(undefined),
      resolveRequestLimits(undefined),
      cache,
    );
  }

  it("keeps the answer of a range that redirects to an exact version under the final URL only", async () => {
    const range = "https://unpkg.com/pkg@%5E1.0.0/index.js";
    const exact = "https://unpkg.com/pkg@1.0.0/index.js";
    const redirect = {
      url: range,
      response: () => new HttpResponse(null, { status: 302, headers: { location: exact } }),
    };
    const fetcher = createFetcher();
    // The range asks the CDN in each build; the redirect step is a request of its own.
    serve([redirect, cdnBody(exact, "export const actual = 1;"), redirect]);
    serve([cdnBody(exact, "export const actual = 1;")]);
    for (let build = 0; build < 2; build++) {
      fetcher.startBuild();
      const answer = await fetcher.fetch(range);
      expect(answer.url).toBe(exact);
    }
    // The final URL itself is answered from the cache in a third build.
    fetcher.startBuild();
    const kept = await fetcher.fetch(exact);
    expect(new TextDecoder().decode(kept.contents)).toBe("export const actual = 1;");
    await fetcher.endBuild();
  });

  it("keeps an exact version that redirects to another file under both URLs", async () => {
    const written = "https://esm.unpkg.com/pkg@1.0.0?target=es2022";
    const final = "https://esm.unpkg.com/pkg@1.0.0";
    const fetcher = createFetcher();
    fetcher.startBuild();
    serve([
      {
        url: written,
        response: () => new HttpResponse(null, { status: 302, headers: { location: final } }),
      },
      cdnBody(final, "export const actual = 2;"),
    ]);
    for (const url of [written, final, written]) {
      fetcher.startBuild();
      expect((await fetcher.fetch(url)).url).toBe(final);
    }
    await fetcher.endBuild();
  });

  it("asks again in the next build for an answer that it did not keep", async () => {
    const url = "https://unpkg.com/pkg@1.0.0/missing.js";
    const fetcher = createFetcher();
    const missing = { url, response: () => new HttpResponse(null, { status: 404 }) };
    serve([missing, missing]);
    for (let build = 0; build < 2; build++) {
      fetcher.startBuild();
      expect((await fetcher.fetch(url, { errorBody: false })).status).toBe(404);
    }
    await fetcher.endBuild();
  });
});

describe("rebuilds of one esbuild context with the memory cache", () => {
  const project = useTemporaryDirectory("cdn-response-cache-");

  function watchOptions(plugin: Options, source: string): BuildOptions {
    return {
      absWorkingDir: project.root,
      stdin: { contents: source, resolveDir: project.root, sourcefile: "app.js" },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports(plugin)],
    };
  }

  it.each(syntheticCdnModes)(
    "requests only the tag again on $name in mode $mode",
    async ({ cdn, mode }) => {
      const watch = await context(
        watchOptions({ ...cdn.options, mode }, 'export { actual } from "dep";'),
      );
      try {
        for (let build = 0; build < 3; build++) {
          const tag = syntheticManifest(cdn, "dep", "latest", "1.0.0");
          // The answer for `latest` is also the package.json of 1.0.0, so published files need
          // no second package.json.
          const files = syntheticPackage(cdn, mode, "dep@1.0.0", "export const actual = 42;", {
            manifest: false,
          });
          serve(build === 0 ? [tag, ...files] : [tag]);
          const result = await watch.rebuild();
          expect(result.warnings).toEqual([]);
          expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
          serve.verify();
        }
      } finally {
        await watch.dispose();
      }
    },
  );

  it("requests nothing in a rebuild when a lockfile answers the tag", async () => {
    const [cdn, mode] = [unpkg, "published"] as const;
    const watch = await context(
      watchOptions({ ...cdn.options, mode, lockfile: true }, 'export { actual } from "dep";'),
    );
    try {
      serve([
        syntheticManifest(cdn, "dep", "latest", "1.0.0"),
        ...syntheticPackage(cdn, mode, "dep@1.0.0", "export const actual = 42;", {
          manifest: false,
        }),
      ]);
      expect(readCdnCaseValue((await watch.rebuild()).outputFiles?.[0]?.text ?? "")).toBe(42);
      serve.verify();
      // No route: the strict ledger fails the test on any request.
      expect(readCdnCaseValue((await watch.rebuild()).outputFiles?.[0]?.text ?? "")).toBe(42);
    } finally {
      await watch.dispose();
    }
  });

  it("requests only the new file after the user edits a file of the project", async () => {
    await project.write({ "app.js": 'export { actual } from "dep@1.0.0";' });
    const watch = await context({
      ...watchOptions({ cdn: "unpkg" }, ""),
      stdin: undefined,
      entryPoints: [join(project.root, "app.js")],
    });
    try {
      serve([
        syntheticManifest(unpkg, "dep", "1.0.0", "1.0.0"),
        cdnBody("https://unpkg.com/dep@1.0.0/index.js", "export const actual = 1;"),
      ]);
      expect(readCdnCaseValue((await watch.rebuild()).outputFiles?.[0]?.text ?? "")).toBe(1);
      serve.verify();

      await project.write({
        "app.js": `import { actual as first } from "dep@1.0.0";
          import { extra } from "dep@1.0.0/extra.js";
          export const actual = first + extra;`,
      });
      serve([cdnBody("https://unpkg.com/dep@1.0.0/extra.js", "export const extra = 41;")]);
      expect(readCdnCaseValue((await watch.rebuild()).outputFiles?.[0]?.text ?? "")).toBe(42);
    } finally {
      await watch.dispose();
    }
  });

  it("keeps nothing with cache: false", async () => {
    const watch = await context(
      watchOptions({ cdn: "unpkg", cache: false }, 'export { actual } from "dep@1.0.0";'),
    );
    try {
      for (let build = 0; build < 2; build++) {
        serve([
          cdnBody(
            "https://unpkg.com/dep@1.0.0/package.json",
            JSON.stringify({ name: "dep", version: "1.0.0", main: "./index.js" }),
          ),
          cdnBody("https://unpkg.com/dep@1.0.0/index.js", "export const actual = 42;"),
        ]);
        expect(readCdnCaseValue((await watch.rebuild()).outputFiles?.[0]?.text ?? "")).toBe(42);
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
  });
});

const project = useTemporaryDirectory("cdn-response-disk-cache-");

const entry = "https://unpkg.com/dep@1.0.0/index.js";

const manifestUrl = "https://unpkg.com/dep@1.0.0/package.json";

const source = 'export { actual } from "dep@1.0.0";';

const depRoutes = () => [
  cdnManifest(manifestUrl, { name: "dep", version: "1.0.0", main: "./index.js" }),
  cdnBody(entry, "export const actual = 42;"),
];

/** Builds `code` with a new plugin instance, so that only the disk can carry answers from one build to the next. */
function buildWithCache(code: string, plugin: Options, options: BuildOptions = {}) {
  return build({
    absWorkingDir: project.root,
    stdin: { contents: code, resolveDir: project.root, sourcefile: "app.js" },
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    write: false,
    plugins: [CDNImports({ cdn: "unpkg", cache: project.path("cache"), ...plugin })],
    ...options,
  });
}

const entryName = (url: string) => createHash("sha256").update(url).digest("hex");

const entryPath = (url: string, extension: "json" | "body") =>
  project.path("cache", "v2", `${entryName(url)}.${extension}`);

/** Fills the cache with `dep@1.0.0` and checks the ledger of that first build. */
async function fillCache(plugin: Options = {}) {
  serve(depRoutes());
  expect(readBuildValue(await buildWithCache(source, plugin))).toBe(42);
  serve.verify();
}

describe("the disk cache", () => {
  it("answers a second plugin instance with no request, and gives the same bytes", async () => {
    serve(depRoutes());
    const cold = await buildWithCache(source, {});
    serve.verify();
    // No route: the strict ledger fails the test on any request.
    const warm = await buildWithCache(source, {});
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
    expect(readBuildValue(warm)).toBe(42);
  });

  it("writes a metadata file and a body for each URL, and no temporary file", async () => {
    await fillCache();
    const files = (await readdir(project.path("cache", "v2"))).sort();
    expect(files).toEqual(
      [
        `${entryName(entry)}.body`,
        `${entryName(entry)}.json`,
        `${entryName(manifestUrl)}.body`,
        `${entryName(manifestUrl)}.json`,
      ].sort(),
    );
    const metadata = JSON.parse(await readFile(entryPath(entry, "json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(metadata).toMatchObject({
      format: 2,
      url: entry,
      responseUrl: entry,
      status: 200,
      byteLength: 25,
    });
  });

  it.each([
    ["a body that does not match its hash", "body", "export const actual = 666;"],
    ["a body of another length", "body", "export const actual = 4;"],
    ["a metadata file that is cut off", "json", '{"format":1,"url":'],
    ["a metadata file that is no JSON object", "json", "[]"],
  ] as const)("requests again over %s, and replaces the entry", async (_name, file, contents) => {
    await fillCache();
    await writeFile(entryPath(entry, file), contents);
    serve([cdnBody(entry, "export const actual = 42;")]);
    expect(readBuildValue(await buildWithCache(source, {}))).toBe(42);
    serve.verify();
    // The replaced entry answers the next build.
    expect(readBuildValue(await buildWithCache(source, {}))).toBe(42);
  });

  it("does not use an entry whose metadata names another URL", async () => {
    await fillCache();
    const path = entryPath(entry, "json");
    const metadata = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    await writeFile(
      path,
      JSON.stringify({ ...metadata, url: "https://unpkg.com/other@1.0.0/index.js" }),
    );
    serve([cdnBody(entry, "export const actual = 42;")]);
    expect(readBuildValue(await buildWithCache(source, {}))).toBe(42);
  });

  // Two instances stand for two processes that share the directory.
  function twoWriters() {
    const directory = project.path("cache");
    return [createCdnResponseDiskCache(directory), createCdnResponseDiskCache(directory)];
  }
  const kept = (body: string) => ({
    status: 200,
    url: entry,
    contentType: "text/javascript",
    contents: new TextEncoder().encode(body),
  });
  async function writeAtOnce(bodies: [string, string]) {
    const writers = twoWriters();
    for (let round = 0; round < 20; round++) {
      writers.forEach((writer, index) => writer.write(entry, kept(bodies[index] ?? "")));
    }
    expect(await Promise.all(writers.map((writer) => writer.endBuild()))).toEqual([[], []]);
    const leftovers = (await readdir(project.path("cache", "v2"))).filter((name) =>
      name.endsWith(".tmp"),
    );
    expect(leftovers).toEqual([]);
    const read = await createCdnResponseDiskCache(project.path("cache")).read(entry);
    return read && new TextDecoder().decode(read.contents);
  }

  it("leaves a valid entry when two processes write the same answer at once", async () => {
    // Only an answer that never changes is kept, so two writers of one URL write the same bytes.
    expect(await writeAtOnce(["export const actual = 42;", "export const actual = 42;"])).toBe(
      "export const actual = 42;",
    );
  });

  it("never reads a body with the metadata of another write", async () => {
    // Two different bodies for one URL can only come from a CDN that broke its promise. The body
    // of one writer may end beside the metadata of the other; the hash then makes it a miss.
    const read = await writeAtOnce(["export const actual = 0;", "export const actual = 1;"]);
    expect([undefined, "export const actual = 0;", "export const actual = 1;"]).toContain(read);
  });

  it("warns once in a build when it cannot write, and the build goes on", async () => {
    await project.write({ "not-a-directory": "a file" });
    serve(depRoutes());
    const result = await buildWithCache(source, {
      cache: project.path("not-a-directory", "cache"),
    });
    expect(readBuildValue(result)).toBe(42);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringMatching(
        /^Could not write the CDN response cache in .*not-a-directory[\\/]cache: .*\. This build keeps responses in memory only\.$/u,
      ),
    ]);
  });

  it("is not read by a build with cache: false", async () => {
    await fillCache();
    serve(depRoutes());
    expect(readBuildValue(await buildWithCache(source, { cache: false }))).toBe(42);
  });
});

describe("cache.offline", () => {
  const offline = () => ({ cache: { dir: project.path("cache"), offline: true } });

  it("builds from a full cache with no request", async () => {
    await fillCache();
    expect(readBuildValue(await buildWithCache(source, offline()))).toBe(42);
  });

  it("finds a file whose import omits the extension, after a build with the network filled the cache", async () => {
    // The build with the network got a 404 for lib.js and lib.json, and no 404 is kept. Offline,
    // the search reads those cache misses as missing files, as the first build did.
    const lib = "https://unpkg.com/dep@1.0.0";
    const missing = [".js", ".json", ".node", ".cjs"].map((extension) =>
      cdnMissing(`${lib}/lib${extension}`),
    );
    serve([
      cdnManifest(`${lib}/package.json`, { name: "dep", version: "1.0.0", main: "./index.js" }),
      cdnBody(`${lib}/index.js`, 'module.exports = require("./lib");'),
      ...missing,
      cdnBody(`${lib}/lib/index.js`, "module.exports = 42;"),
    ]);
    const code = 'import value from "dep@1.0.0"; export const actual = value;';
    expect(readBuildValue(await buildWithCache(code, {}))).toBe(42);
    serve.verify();
    // No route: the strict ledger fails the test on any request.
    expect(readBuildValue(await buildWithCache(code, offline()))).toBe(42);
  });

  it("fails on a URL that the cache does not hold, and names it", async () => {
    expect(await buildErrors(buildWithCache(source, offline()))).toEqual([
      expect.stringContaining(
        `Refused to request ${manifestUrl}: the "cache.offline" option allows no network request, and the cache in ${project.path("cache")} has no answer for this URL.`,
      ),
    ]);
  });

  it("fails on a tag, whose answer is never kept, unless the lockfile answers it", async () => {
    const tagSource = 'export { actual } from "dep";';
    serve([
      cdnManifest("https://unpkg.com/dep@latest/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(entry, "export const actual = 42;"),
    ]);
    expect(readBuildValue(await buildWithCache(tagSource, { lockfile: true }))).toBe(42);
    serve.verify();

    expect(await buildErrors(buildWithCache(tagSource, offline()))).toEqual([
      expect.stringContaining("Refused to request https://unpkg.com/dep@latest/package.json"),
    ]);
    // The lockfile gives the exact version, and the answer for `latest` is kept as the
    // package.json of that version.
    expect(readBuildValue(await buildWithCache(tagSource, { ...offline(), lockfile: true }))).toBe(
      42,
    );
  });
});

describe("the options of a build that reads the disk cache", () => {
  it("refuses a kept answer from a host that the network option does not allow", async () => {
    const url = "https://example.test/lib.js";
    serve([
      {
        url,
        response: () =>
          new HttpResponse("export const actual = 42;", {
            headers: { "cache-control": "public, max-age=31536000, immutable" },
          }),
      },
    ]);
    const code = `export { actual } from "${url}";`;
    expect(readBuildValue(await buildWithCache(code, {}))).toBe(42);
    serve.verify();
    const errors = await buildErrors(buildWithCache(code, { network: { hosts: "cdn" } }));
    expect(errors).toEqual([expect.stringContaining("example.test")]);
  });

  it("refuses a kept answer whose redirect ended on a host that the network option does not allow", async () => {
    const mirror = "https://mirror.test/dep/index.js";
    serve([
      cdnManifest(manifestUrl, { name: "dep", version: "1.0.0", main: "./index.js" }),
      {
        url: entry,
        response: () => new HttpResponse(null, { status: 302, headers: { location: mirror } }),
      },
      cdnBody(mirror, "export const actual = 42;"),
    ]);
    expect(readBuildValue(await buildWithCache(source, {}))).toBe(42);
    serve.verify();
    const errors = await buildErrors(buildWithCache(source, { network: { hosts: "cdn" } }));
    expect(errors).toEqual([expect.stringContaining("mirror.test")]);
  });

  it("applies limits.maxResponseBytes to a kept answer", async () => {
    await fillCache();
    const errors = await buildErrors(buildWithCache(source, { limits: { maxResponseBytes: 10 } }));
    expect(errors).toEqual([expect.stringContaining('"limits.maxResponseBytes"')]);
  });
});

describe("a warm cache gives the build of a cold one", () => {
  it("with a report of two versions of a shared package", async () => {
    const routes = () => [
      cdnManifest("https://unpkg.com/lib@1.0.0/package.json", {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
        dependencies: { dep: "2.0.0" },
      }),
      cdnBody("https://unpkg.com/lib@1.0.0/index.js", 'export { actual as fromLib } from "dep";'),
      cdnManifest("https://unpkg.com/dep@2.0.0/package.json", {
        name: "dep",
        version: "2.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/dep@2.0.0/index.js", "export const actual = 2;"),
      ...depRoutes(),
    ];
    const code =
      'import { fromLib } from "lib@1.0.0"; import { actual as own } from "dep@1.0.0"; export const actual = [own, fromLib];';
    serve(routes());
    const cold = await buildWithCache(code, {});
    serve.verify();
    const warm = await buildWithCache(code, {});
    expect(readBuildValue(warm)).toEqual([42, 2]);
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
    expect(warm.warnings.map(({ text }) => text)).toEqual(cold.warnings.map(({ text }) => text));
    expect(cold.warnings.map(({ text }) => text)).toEqual([
      expect.stringMatching(/^Two versions of one package are in the bundle: dep@1\.0\.0, /u),
    ]);
  });

  it("with a resolvePackage hook that changes the version", async () => {
    const plugin: Options = {
      resolvePackage: (request) => (request.name === "dep" ? { version: "1.0.0" } : undefined),
    };
    serve(depRoutes());
    const cold = await buildWithCache('export { actual } from "dep@9.9.9";', plugin);
    serve.verify();
    const warm = await buildWithCache('export { actual } from "dep@9.9.9";', plugin);
    expect(readBuildValue(warm)).toBe(42);
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
  });

  it("with the CommonJS view of a shared package", async () => {
    const buildUrl = "https://esm.sh/dep@1.0.0?target=es2022";
    const code =
      'import { actual as imported } from "dep@1.0.0"; export const actual = imported === require("dep@1.0.0").actual;';
    serve([cdnBody(buildUrl, "export const actual = {};")]);
    const cold = await buildWithCache(code, { cdn: "esm" });
    serve.verify();
    const warm = await buildWithCache(code, { cdn: "esm" });
    expect(readBuildValue(warm)).toBe(true);
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
  });

  it("with published files in place of a CDN build that failed, which it requests again", async () => {
    const buildUrl = "https://cdn.jsdelivr.net/npm/dep@1.0.0/+esm";
    const failed = {
      url: buildUrl,
      response: () => new HttpResponse("Couldn't find the requested file.", { status: 404 }),
    };
    const published = [
      cdnManifest("https://cdn.jsdelivr.net/npm/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://cdn.jsdelivr.net/npm/dep@1.0.0/index.js", "export const actual = 42;"),
    ];
    serve([failed, ...published]);
    const cold = await buildWithCache(source, { cdn: "jsdelivr" });
    serve.verify();
    // The failed build is never kept; the published files are.
    serve([failed]);
    const warm = await buildWithCache(source, { cdn: "jsdelivr" });
    expect(readBuildValue(warm)).toBe(42);
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
    expect(warm.warnings.map(({ text }) => text)).toEqual(cold.warnings.map(({ text }) => text));
  });
});
