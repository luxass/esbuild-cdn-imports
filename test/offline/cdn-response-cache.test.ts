import { join } from "node:path";

import type { BuildOptions } from "esbuild";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { CdnResponse } from "../../src/cdn-fetch";
import { createCdnFetcher } from "../../src/cdn-fetch";
import {
  canKeepCdnResponse,
  createCdnResponseCache,
  resolveCdnResponseCacheSettings,
} from "../../src/cdn-response-cache";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { resolveNetworkPolicy } from "../../src/network-policy";
import { resolveCdnImportsOptions } from "../../src/plugin-options";
import { resolveRequestLimits } from "../../src/request-limits";
import { readCdnCaseValue } from "./build-cdn-case";
import { useTemporaryDirectory } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { unpkg } from "./synthetic-cdn-packages";
import { syntheticCdnModes, syntheticManifest, syntheticPackage } from "./synthetic-cdn-packages";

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
    [{ directory: "c" }, 'Unknown key in the "cache" option: "directory". Use "dir" or "offline".'],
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
    fetcher.endBuild();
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
    fetcher.endBuild();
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
    fetcher.endBuild();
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
