import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors, readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// `limits.maxRequests`, `limits.maxResponseBytes`, `limits.maxTotalBytes`, and
// `limits.maxUrlLength`.
//
// Before these limits, one import could make the plugin send any number of requests, to hosts
// that a module names, and keep any number of bytes in memory. In a service that bundles code
// of its users, the user spends one line and the server spends its memory, its bandwidth, and
// its good name with the hosts that get the requests. Each limit is counted for one build in
// `src/cdn-fetch.ts`.
const serve = useCdnHttp();

function limitError(name: string, value: number, url: string, detail: string): string {
  return `The request for ${url} reached the limit "limits.${name}" (${value}): ${detail}. To change the limit, set "limits.${name}" in the plugin options.`;
}

const chainUrl = (index: number) => `https://files.example/chain/${index}.js`;

/** Serves the first `count` modules of a chain in which each module names the next one. */
function serveChain(count: number, last?: number) {
  serve(
    Array.from({ length: count }, (_, index) =>
      cdnBody(
        chainUrl(index),
        index === last
          ? "export const actual = 42;"
          : `export { actual } from ${JSON.stringify(chainUrl(index + 1))};`,
      ),
    ),
  );
}

describe("limits.maxRequests", () => {
  it("allows 300 requests for one import and a chain of 250 modules with the default of 10,000", async () => {
    const fanOutUrl = "https://files.example/fan-out.js";
    const targets = Array.from({ length: 300 }, (_, index) => `https://other.example/${index}.js`);
    serve([
      cdnBody(fanOutUrl, targets.map((url) => `import ${JSON.stringify(url)};`).join("\n")),
      ...targets.map((url) => cdnBody(url, "")),
    ]);
    serveChain(250, 249);

    const result = await buildCdnCase(
      `import ${JSON.stringify(fanOutUrl)}; export { actual } from ${JSON.stringify(chainUrl(0))};`,
      {},
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("fails the build at the request after the limit, and does not send that request", async () => {
    // The ledger serves 100 modules. The import of the 101st gets the error.
    serveChain(100);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(chainUrl(0))};`, {
        limits: { maxRequests: 100 },
      }),
    );

    expect(errors.map((error) => error.text)).toEqual([
      limitError("maxRequests", 100, chainUrl(100), "the build has already made 100 requests"),
    ]);
    // The error is on the import that asked for the request, with no stack of the plugin.
    expect(errors[0]?.location?.file).toBe(`cdn-imports:${chainUrl(99)}`);
    expect(errors[0]?.notes).toEqual([]);
  });

  it("counts each request for a file that does not exist", async () => {
    // An import without an extension is probed: `.js`, `.mjs`, `.json`, then the same for
    // `index` in that directory, then the path as written. That is 7 requests for one import.
    const root = "https://unpkg.com/dep@1.0.0";
    const missing = (path: string) => ({
      url: `${root}/${path}`,
      response: () => new Response(null, { status: 404 }),
    });
    serve([
      cdnManifest(`${root}/package.json`, { name: "dep", version: "1.0.0", main: "./index.js" }),
      cdnBody(`${root}/index.js`, 'import "./missing";'),
      missing("missing.js"),
      missing("missing.mjs"),
      missing("missing.json"),
    ]);

    // 5 requests are allowed. The probe for `missing/index.js` is the 6th. The probe does not
    // take the error for "no such file" and go on to the next candidate.
    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', {
        cdn: "unpkg",
        versions: { dep: "1.0.0" },
        limits: { maxRequests: 5 },
      }),
    );

    expect(texts).toEqual([
      limitError(
        "maxRequests",
        5,
        `${root}/missing/index.js`,
        "the build has already made 5 requests",
      ),
    ]);
  });

  it("counts each attempt of a request, and does not try a request again after the limit", async () => {
    const url = "https://unpkg.com/dep@1.0.0/index.js";
    serve([{ url, response: () => new HttpResponse(null, { status: 503 }) }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, { limits: { maxRequests: 1 } }),
    );

    expect(texts).toEqual([
      limitError("maxRequests", 1, url, "the build has already made 1 requests"),
    ]);
  });
});

describe("limits.maxResponseBytes", () => {
  it("reads a response of 8 MB with the default of 100 MiB", async () => {
    const url = "https://files.example/large.txt";
    const megabyte = "x".repeat(1024 * 1024);
    serve([cdnBody(url, megabyte.repeat(8))]);

    const result = await buildCdnCase(
      `import text from ${JSON.stringify(url)}; export const actual = text.length;`,
      {},
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(8 * 1024 * 1024);
  });

  it("stops the download of a body that is larger, while the body arrives", async () => {
    // The body has no end and no Content-Length header: only a limit that is checked for each
    // chunk can stop it. The test counts the chunks that the plugin took.
    const url = "https://files.example/endless.js";
    const chunk = new TextEncoder().encode(`/* ${"x".repeat(1000)} */\n`);
    let chunksTaken = 0;
    const endless = () =>
      new HttpResponse(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              chunksTaken += 1;
              controller.enqueue(chunk);
            },
          },
          { highWaterMark: 0 },
        ),
      );
    // One route: the plugin does not try a request again after a limit.
    serve([{ url, response: endless }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { maxResponseBytes: 10_000 },
      }),
    );

    expect(texts).toEqual([
      limitError("maxResponseBytes", 10_000, url, "the response is larger than 10000 bytes"),
    ]);
    // 10 chunks are 10,070 bytes. The plugin took those and not many more.
    expect(chunksTaken).toBeGreaterThanOrEqual(10);
    expect(chunksTaken).toBeLessThan(50);
  });

  it("does not start the download when the Content-Length header names a larger body", async () => {
    const url = "https://files.example/large.js";
    let chunksTaken = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksTaken += 1;
          controller.enqueue(new Uint8Array(1000));
        },
      },
      { highWaterMark: 0 },
    );
    serve([
      {
        url,
        response: () => new HttpResponse(body, { headers: { "content-length": "5000000" } }),
      },
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { maxResponseBytes: 10_000 },
      }),
    );

    expect(texts).toEqual([
      limitError(
        "maxResponseBytes",
        10_000,
        url,
        "the response is 5000000 bytes, by its Content-Length header",
      ),
    ]);
    // The body is discarded, not read: at most the chunk that the stream had ready.
    expect(chunksTaken).toBeLessThan(3);
  });

  it("allows a body of exactly the limit", async () => {
    const url = "https://files.example/exact.txt";
    serve([cdnBody(url, "x".repeat(10_000))]);

    const result = await buildCdnCase(
      `import text from ${JSON.stringify(url)}; export const actual = text.length;`,
      { limits: { maxResponseBytes: 10_000 } },
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(10_000);
  });

  it("applies to a package.json and to a file that a probe finds", async () => {
    const root = "https://unpkg.com/dep@1.0.0";
    serve([
      cdnManifest(`${root}/package.json`, {
        name: "dep",
        version: "1.0.0",
        description: "x".repeat(2000),
      }),
    ]);
    const options = {
      cdn: "unpkg",
      versions: { dep: "1.0.0" },
      limits: { maxResponseBytes: 1000 },
    } as const;

    const manifestErrors = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', options),
    );

    // The mocked responses have a Content-Length header, so the plugin reads no byte of them.
    expect(manifestErrors).toHaveLength(1);
    expect(manifestErrors[0]).toMatch(
      /^The request for https:\/\/unpkg\.com\/dep@1\.0\.0\/package\.json reached the limit "limits\.maxResponseBytes" \(1000\): the response is \d+ bytes, by its Content-Length header\./u,
    );

    serve([
      cdnManifest(`${root}/package.json`, { name: "dep", version: "1.0.0" }),
      cdnBody(`${root}/index.js`, `/* ${"x".repeat(2000)} */`),
    ]);

    const probeErrors = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', options),
    );

    expect(probeErrors).toHaveLength(1);
    expect(probeErrors[0]).toMatch(
      /^The request for https:\/\/unpkg\.com\/dep@1\.0\.0\/index\.js reached the limit "limits\.maxResponseBytes" \(1000\): /u,
    );
  });
});

describe("limits.maxTotalBytes", () => {
  const body = (index: number, next?: number) =>
    `/* ${"x".repeat(390)} */ ${
      next === undefined
        ? "export const actual = 42;"
        : `export { actual } from ${JSON.stringify(chainUrl(next))};`
    }`.padEnd(500, " ") + `// ${index}`;

  it("fails the build at the response that takes the build over the limit", async () => {
    // Three responses of about 500 bytes each, and a limit of 1,200 bytes for the build.
    serve([
      cdnBody(chainUrl(0), body(0, 1)),
      cdnBody(chainUrl(1), body(1, 2)),
      cdnBody(chainUrl(2), body(2)),
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(chainUrl(0))};`, {
        limits: { maxTotalBytes: 1200 },
      }),
    );

    expect(texts).toEqual([
      limitError(
        "maxTotalBytes",
        1200,
        chainUrl(2),
        "the responses of this build are larger than 1200 bytes in total",
      ),
    ]);
  });

  it("has no limit by default, and allows the same build with a larger limit", async () => {
    for (const limits of [undefined, { maxTotalBytes: 2000 }, { maxTotalBytes: Infinity }]) {
      serve([
        cdnBody(chainUrl(0), body(0, 1)),
        cdnBody(chainUrl(1), body(1, 2)),
        cdnBody(chainUrl(2), body(2)),
      ]);

      const result = await buildCdnCase(`export { actual } from ${JSON.stringify(chainUrl(0))};`, {
        limits,
      });

      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    }
  });
});

describe("limits.maxUrlLength", () => {
  it("refuses a URL import of more than 8,192 characters, the default, and names a short form of it", async () => {
    const url = `https://files.example/${"a".repeat(8200)}.js`;

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {}),
    );

    expect(texts).toEqual([
      limitError(
        "maxUrlLength",
        8192,
        `${url.slice(0, 300)}… (${url.length} characters)`,
        `the URL has ${url.length} characters`,
      ),
    ]);
  });

  it("requests a URL of exactly the limit", async () => {
    const prefix = "https://files.example/";
    const url = `${prefix}${"a".repeat(8192 - prefix.length - 3)}.js`;
    serve([cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {});

    expect(url).toHaveLength(8192);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  // A pattern in `exports` puts the matched part of the subpath in the place of each `*` of its
  // target. The target has 1,000 stars and the subpath has 1,000 characters, so the file URL
  // has 1,000 times 1,000 characters. Before the limit, 12,000 of each gave a URL of 144 MB:
  // one build then took 72 seconds and 1.1 GB of memory.
  const stars = 1_000;
  const subpath = "a".repeat(1_000);
  const amplifyingManifest = cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
    name: "dep",
    version: "1.0.0",
    exports: { "./*": `./${"*".repeat(stars)}.js` },
  });
  const unpkg = { cdn: "unpkg", versions: { dep: "1.0.0" } } as const;

  it("refuses the URL of one million characters that an exports pattern makes, and requests nothing for it", async () => {
    serve([amplifyingManifest]);
    const fileUrl = `https://unpkg.com/dep@1.0.0/${subpath.repeat(stars)}.js`;

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import "dep/${subpath}";`, unpkg),
    );

    expect(texts).toEqual([
      limitError(
        "maxUrlLength",
        8192,
        `${fileUrl.slice(0, 300)}… (${fileUrl.length} characters)`,
        `the URL has ${fileUrl.length} characters`,
      ),
    ]);
  });

  it("requests that URL when the limit allows it", async () => {
    const fileUrl = `https://unpkg.com/dep@1.0.0/${subpath.repeat(stars)}.js`;
    serve([amplifyingManifest, cdnBody(fileUrl, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from "dep/${subpath}";`, {
      ...unpkg,
      limits: { maxUrlLength: 2_000_000 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("applies to each step of a redirect", async () => {
    const start = "https://files.example/start.js";
    const longUrl = `https://files.example/${"a".repeat(200)}.js`;
    serve([{ url: start, response: () => HttpResponse.redirect(longUrl, 302) }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(start)};`, {
        limits: { maxUrlLength: 100 },
      }),
    );

    expect(texts).toEqual([
      limitError("maxUrlLength", 100, longUrl, `the URL has ${longUrl.length} characters`),
    ]);
  });
});
