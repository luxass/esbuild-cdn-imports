import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";

import type { BuildOptions, BuildResult } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { createCdnResponseDiskCache } from "../../src/cdn-response-disk-cache";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";
import { buildErrors, useTemporaryDirectory } from "./esbuild-feature-fixtures";

const serve = useCdnHttp();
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

function valueOf(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

const entryName = (url: string) => createHash("sha256").update(url).digest("hex");
const entryPath = (url: string, extension: "json" | "body") =>
  project.path("cache", "v1", `${entryName(url)}.${extension}`);

/** Fills the cache with `dep@1.0.0` and checks the ledger of that first build. */
async function fillCache(plugin: Options = {}) {
  serve(depRoutes());
  expect(valueOf(await buildWithCache(source, plugin))).toBe(42);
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
    expect(valueOf(warm)).toBe(42);
  });

  it("writes a metadata file and a body for each URL, and no temporary file", async () => {
    await fillCache();
    const files = (await readdir(project.path("cache", "v1"))).sort();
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
      format: 1,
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
    expect(valueOf(await buildWithCache(source, {}))).toBe(42);
    serve.verify();
    // The replaced entry answers the next build.
    expect(valueOf(await buildWithCache(source, {}))).toBe(42);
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
    expect(valueOf(await buildWithCache(source, {}))).toBe(42);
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
    const leftovers = (await readdir(project.path("cache", "v1"))).filter((name) =>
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
    expect(valueOf(result)).toBe(42);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringMatching(
        /^Could not write the CDN response cache in .*not-a-directory\/cache: .*\. This build keeps responses in memory only\.$/u,
      ),
    ]);
  });

  it("is not read by a build with cache: false", async () => {
    await fillCache();
    serve(depRoutes());
    expect(valueOf(await buildWithCache(source, { cache: false }))).toBe(42);
  });
});

describe("cache.offline", () => {
  const offline = () => ({ cache: { dir: project.path("cache"), offline: true } });

  it("builds from a full cache with no request", async () => {
    await fillCache();
    expect(valueOf(await buildWithCache(source, offline()))).toBe(42);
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
    expect(valueOf(await buildWithCache(tagSource, { lockfile: true }))).toBe(42);
    serve.verify();

    expect(await buildErrors(buildWithCache(tagSource, offline()))).toEqual([
      expect.stringContaining("Refused to request https://unpkg.com/dep@latest/package.json"),
    ]);
    // The lockfile gives the exact version, and the answer for `latest` is kept as the
    // package.json of that version.
    expect(valueOf(await buildWithCache(tagSource, { ...offline(), lockfile: true }))).toBe(42);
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
    expect(valueOf(await buildWithCache(code, {}))).toBe(42);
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
    expect(valueOf(await buildWithCache(source, {}))).toBe(42);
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
    expect(valueOf(warm)).toEqual([42, 2]);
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
    expect(valueOf(warm)).toBe(42);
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
    expect(valueOf(warm)).toBe(true);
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
    expect(valueOf(warm)).toBe(42);
    expect(warm.outputFiles?.[0]?.text).toBe(cold.outputFiles?.[0]?.text);
    expect(warm.warnings.map(({ text }) => text)).toEqual(cold.warnings.map(({ text }) => text));
  });
});
