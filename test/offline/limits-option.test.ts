import type { BuildContext } from "esbuild";
import { build, context } from "esbuild";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_REQUEST_LIMITS,
  resolveRequestLimits,
} from "../../src/core/network/request-limits";
import { resolveCdnImportsOptions } from "../../src/core/options/plugin-options";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import {
  buildCdnCase,
  buildCdnCaseWithWarnings,
  readCdnCaseValue,
  readBuildErrorTexts,
  readBuildErrors,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp, cdnManifest } from "./cdn-http";

// The `limits` option: its defaults, the values that it accepts, and that each limit belongs
// to one build. Then the tests of each limit: timeouts, request counts, and sizes. The limit of
// redirects is with the redirect steps in `network-option.test.ts`.
const serve = useCdnHttp();

/** Passes a value that the type of the option does not allow, as a JavaScript caller can. */
function createPlugin(limits: unknown) {
  return () => CDNImports({ limits } as Options);
}

const limitNames = Object.keys(DEFAULT_REQUEST_LIMITS) as Array<
  keyof typeof DEFAULT_REQUEST_LIMITS
>;

const timeLimits = ["requestTimeout", "buildTimeout"];

const limitsThatCanBeOff = ["buildTimeout", "maxTotalBytes"];

describe("defaults", () => {
  it("has these values", () => {
    expect(resolveCdnImportsOptions().limits).toEqual({
      requestTimeout: 30_000,
      buildTimeout: Infinity,
      maxRequests: 10_000,
      maxResponseBytes: 104_857_600,
      maxTotalBytes: Infinity,
      maxUrlLength: 8192,
      maxRedirects: 10,
      concurrentRequests: 24,
    });
  });

  it("keeps the default of each limit that the option does not set", () => {
    expect(resolveRequestLimits({ maxRequests: 500, buildTimeout: undefined })).toEqual({
      ...DEFAULT_REQUEST_LIMITS,
      maxRequests: 500,
    });
  });
});

describe("values", () => {
  it.each(limitNames)(
    "rejects a negative number and a value that is not a number for %s",
    (name) => {
      for (const value of [-1, Number.NaN, "100", null, true, [100]]) {
        const written = typeof value === "number" ? String(value) : JSON.stringify(value);
        expect(createPlugin({ [name]: value }), written).toThrow(
          `Unknown limit in the "limits.${name}" option: ${written}. Use `,
        );
      }
    },
  );

  it.each(limitNames.filter((name) => name !== "maxRedirects"))("rejects 0 for %s", (name) => {
    expect(createPlugin({ [name]: 0 })).toThrow(
      `Unknown limit in the "limits.${name}" option: 0. Use `,
    );
  });

  it("accepts 0 for maxRedirects, which follows no redirect", () => {
    expect(resolveRequestLimits({ maxRedirects: 0 }).maxRedirects).toBe(0);
    expect(createPlugin({ maxRedirects: -1 })).toThrow(
      'Unknown limit in the "limits.maxRedirects" option: -1. Use a whole number, 0 or above.',
    );
    expect(createPlugin({ maxRedirects: 0.5 })).toThrow(
      'Unknown limit in the "limits.maxRedirects" option: 0.5. Use a whole number, 0 or above.',
    );
  });

  it.each(limitNames.filter((name) => !limitsThatCanBeOff.includes(name)))(
    "rejects Infinity for %s, which has a default value",
    (name) => {
      expect(createPlugin({ [name]: Infinity })).toThrow(
        `Unknown limit in the "limits.${name}" option: Infinity. Use `,
      );
    },
  );

  it.each(limitsThatCanBeOff)("accepts Infinity for %s, which turns the limit off", (name) => {
    expect(resolveRequestLimits({ [name]: Infinity })).toEqual(DEFAULT_REQUEST_LIMITS);
  });

  it.each(limitNames.filter((name) => !timeLimits.includes(name)))(
    "rejects a number that is not whole for %s",
    (name) => {
      expect(createPlugin({ [name]: 1.5 })).toThrow(
        `Unknown limit in the "limits.${name}" option: 1.5. Use a whole number`,
      );
    },
  );

  it.each(timeLimits)(
    "accepts a part of a millisecond, and rejects more than a timer can hold, for %s",
    (name) => {
      expect(resolveRequestLimits({ [name]: 0.5 })[name as "requestTimeout"]).toBe(0.5);
      expect(createPlugin({ [name]: 2_147_483_648 })).toThrow(
        `Unknown limit in the "limits.${name}" option: 2147483648. Use a number of milliseconds above 0 and at most 2147483647`,
      );
    },
  );

  it("names the values that a limit accepts", () => {
    expect(createPlugin({ maxRequests: 0 })).toThrow(
      'Unknown limit in the "limits.maxRequests" option: 0. Use a whole number above 0.',
    );
    expect(createPlugin({ maxTotalBytes: -5 })).toThrow(
      'Unknown limit in the "limits.maxTotalBytes" option: -5. Use a whole number above 0, or Infinity for no limit.',
    );
    expect(createPlugin({ requestTimeout: 0 })).toThrow(
      'Unknown limit in the "limits.requestTimeout" option: 0. Use a number of milliseconds above 0 and at most 2147483647.',
    );
    expect(createPlugin({ buildTimeout: 0 })).toThrow(
      'Unknown limit in the "limits.buildTimeout" option: 0. Use a number of milliseconds above 0 and at most 2147483647, or Infinity for no limit.',
    );
  });

  it("rejects a key that it does not know, so that a misspelled key does not leave the default", () => {
    expect(createPlugin({ maxRequest: 5 })).toThrow(
      'Unknown key in the "limits" option: "maxRequest". Use one of "requestTimeout", "buildTimeout", "maxRequests", "maxResponseBytes", "maxTotalBytes", "maxUrlLength", "maxRedirects", "concurrentRequests".',
    );
  });

  it.each([
    ["a number", 500],
    ["a list", [500]],
    ["null", null],
    ["a string", "strict"],
  ])("rejects %s for the option itself", (_label, limits) => {
    expect(createPlugin(limits)).toThrow(
      `Unknown limits setting in the "limits" option: ${JSON.stringify(limits)}. Use an object such as { maxRequests: 500 }.`,
    );
  });
});

describe("a limit belongs to one build", () => {
  const first = "https://files.example/first.js";
  const second = "https://files.example/second.js";
  const source = `export { actual } from ${JSON.stringify(first)};`;
  const routes = () => [
    cdnBody(first, `export { actual } from ${JSON.stringify(second)};`),
    cdnBody(second, "export const actual = 42;"),
  ];
  // Each build makes two requests of 60 bytes together. A count over two builds would fail
  // the second build.
  const limits = { maxRequests: 2, maxTotalBytes: 150, buildTimeout: 5_000 };

  let rebuilding: BuildContext | undefined;
  afterEach(async () => {
    await rebuilding?.dispose();
    rebuilding = undefined;
  });

  it("starts at zero for each build that uses one plugin instance", async () => {
    const plugin = CDNImports({ limits });
    for (let round = 0; round < 3; round += 1) {
      serve(routes());
      const result = await build({
        stdin: { contents: source },
        bundle: true,
        format: "iife",
        globalName: "result",
        logLevel: "silent",
        write: false,
        plugins: [plugin],
      });
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
    }
  });

  it("starts at zero for each rebuild of one esbuild context", async () => {
    rebuilding = await context({
      stdin: { contents: source },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports({ limits })],
    });
    for (let round = 0; round < 3; round += 1) {
      serve(routes());
      const result = await rebuilding.rebuild();
      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    }
  });

  it("starts the buildTimeout clock again for each rebuild", async () => {
    rebuilding = await context({
      stdin: { contents: source },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports({ limits: { buildTimeout: 150 } })],
    });
    for (let round = 0; round < 3; round += 1) {
      serve(routes());
      const result = await rebuilding.rebuild();
      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
      // Longer than the time of one build. A clock that started with the first build is over.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  it("fails a rebuild that reaches a limit, and lets the next rebuild pass", async () => {
    const third = "https://files.example/third.js";
    rebuilding = await context({
      stdin: { contents: source },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports({ limits: { maxRequests: 2 } })],
    });

    // This rebuild needs three requests.
    serve([cdnBody(first, `export { actual } from ${JSON.stringify(second)};`)]);
    serve([cdnBody(second, `export { actual } from ${JSON.stringify(third)};`)]);
    expect(await readBuildErrorTexts(rebuilding.rebuild())).toEqual([
      `The request for ${third} reached the limit "limits.maxRequests" (2): the build has already made 2 requests. To change the limit, set "limits.maxRequests" in the plugin options.`,
    ]);

    serve(routes());
    const result = await rebuilding.rebuild();
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("limits.concurrentRequests", () => {
  /** Serves modules that answer only when the test lets them, and counts how many requests are open. */
  function serveHeldModules(urls: string[]) {
    let open = 0;
    let mostOpen = 0;
    const release: Array<() => void> = [];
    serve(
      urls.map((url) => ({
        url,
        response: () => {
          open += 1;
          mostOpen = Math.max(mostOpen, open);
          const answer = new Promise<Response>((resolve) => {
            release.push(() => {
              open -= 1;
              resolve(HttpResponse.text(""));
            });
          });
          return answer as unknown as Response;
        },
      })),
    );
    return {
      open: () => open,
      mostOpen: () => mostOpen,
      /** Lets every open request answer, again and again, until `count` requests were answered. */
      async releaseAll(count: number) {
        for (let answered = 0; answered < count;) {
          await vi.waitFor(() => expect(release.length).toBeGreaterThan(0), { timeout: 5_000 });
          for (const answer of release.splice(0)) {
            answer();
            answered += 1;
          }
        }
      },
    };
  }

  it.each([
    ["24 requests by default", undefined, 24],
    ["as many requests as the option says", { concurrentRequests: 3 }, 3],
    ["one request at a time", { concurrentRequests: 1 }, 1],
  ])("makes %s at the same time", async (_label, limits, expected) => {
    const urls = Array.from({ length: 40 }, (_, index) => `https://files.example/${index}.js`);
    const held = serveHeldModules(urls);

    const building = buildCdnCaseWithWarnings(
      urls.map((url) => `import ${JSON.stringify(url)};`).join("\n"),
      { limits },
    );
    await vi.waitFor(() => expect(held.open()).toBe(expected), { timeout: 5_000 });
    // No further request starts while these are open.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(held.open()).toBe(expected);

    await held.releaseAll(urls.length);
    await building;
    expect(held.mostOpen()).toBe(expected);
  });
});

describe("limits and the three attempts of a request", () => {
  const url = "https://unpkg.com/dep@1.0.0/index.js";
  const overloaded = { url, response: () => new HttpResponse(null, { status: 503 }) };

  it("still tries a request three times when the CDN is overloaded", async () => {
    serve([overloaded, overloaded, cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
      limits: { maxRequests: 3 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("reports the limit, and not the status, when the attempts use up the requests of the build", async () => {
    serve([overloaded, overloaded]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, { limits: { maxRequests: 2 } }),
    );

    expect(texts).toEqual([
      `The request for ${url} reached the limit "limits.maxRequests" (2): the build has already made 2 requests. To change the limit, set "limits.maxRequests" in the plugin options.`,
    ]);
  });

  it("does not try a request again when its body is over the limit", async () => {
    // One route: a second attempt would fail the ledger.
    serve([cdnBody(url, "x".repeat(500))]);

    const [text] = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { maxResponseBytes: 100 },
      }),
    );

    expect(text).toContain('reached the limit "limits.maxResponseBytes" (100)');
  });

  it("does not try a request again when the network option refuses it", async () => {
    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        network: { hosts: ["esm.sh"] },
      }),
    );

    expect(texts).toEqual([
      `Refused to request ${url}: the "network.hosts" option does not allow the host unpkg.com. It allows: esm.sh.`,
    ]);
  });
});

// `limits.requestTimeout`, `limits.buildTimeout`, and the request slots of a build.
//
// Before these limits, a request had no timeout, and all builds of a process shared 24 request
// slots. One build with 24 requests that got no answer stopped the requests of every other
// build, and a response body that never ended kept its build waiting for ever. Now each attempt
// of a request has a time limit for its redirects, headers, and body, and the slots belong to
// one build (`src/core/network/cdn-fetch.ts`).
//
// The tests use limits of some tens of milliseconds and assert only what must happen, not how
// fast. An attempt that takes too long is tried one more time, after 150 milliseconds.

const REQUEST_SLOTS = 24;

// An attempt that takes longer than the limit is tried one more time: two attempts in total.
const TIMEOUT_ATTEMPTS = 2;

// Each answer that a test holds back is released when the test ends, so that no request of
// one test is still open in the next.
const openGates: Array<() => void> = [];

afterEach(() => {
  for (const open of openGates.splice(0)) open();
});

/** A response that arrives only when the test ends: the server accepts the request and sends nothing. */
function neverAnswers(): Response {
  const answer = new Promise<Response>((resolve) => {
    openGates.push(() => resolve(HttpResponse.text("")));
  });
  // MSW waits for the promise, so the plugin gets no response headers.
  return answer as unknown as Response;
}

/** A response whose body sends one small chunk every 10 milliseconds and never ends. */
function neverEnds(): Response {
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setInterval(() => controller.enqueue(new TextEncoder().encode("/* */\n")), 10);
      openGates.push(() => clearInterval(timer));
    },
    cancel() {
      clearInterval(timer);
    },
  });
  return new HttpResponse(body);
}

function requestTimeoutError(url: string, milliseconds: number, attempts = "2 of 2"): string {
  return `The request for ${url} reached the limit "limits.requestTimeout" (${milliseconds}): no complete response arrived within ${milliseconds} milliseconds, in ${attempts} attempts. To change the limit, set "limits.requestTimeout" in the plugin options.`;
}

function buildTimeoutError(url: string, milliseconds: number): string {
  return `The request for ${url} reached the limit "limits.buildTimeout" (${milliseconds}): the requests of this build have taken more than ${milliseconds} milliseconds. To change the limit, set "limits.buildTimeout" in the plugin options.`;
}

describe("two builds in one process", () => {
  it("lets one build complete while 24 requests of another build get no answer", async () => {
    const stalledUrls = Array.from(
      { length: REQUEST_SLOTS },
      (_, index) => `https://stalls.example/${index}.js`,
    );
    let stalledRequests = 0;
    const stalledRoute = (url: string) => ({
      url,
      response: () => {
        stalledRequests += 1;
        return neverAnswers();
      },
    });
    // The stalled build tries each URL two times.
    serve(
      stalledUrls.flatMap((url) =>
        Array.from({ length: TIMEOUT_ATTEMPTS }, () => stalledRoute(url)),
      ),
    );
    const otherUrl = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([cdnBody(otherUrl, "export const actual = 42;")]);

    const stalledBuild = readBuildErrorTexts(
      buildCdnCaseWithWarnings(
        stalledUrls.map((url) => `import ${JSON.stringify(url)};`).join("\n"),
        { limits: { requestTimeout: 100 } },
      ),
    );
    // Every slot of the stalled build is in use.
    await vi.waitFor(() => expect(stalledRequests).toBeGreaterThanOrEqual(REQUEST_SLOTS), {
      timeout: 5_000,
    });

    // Another build, with its own plugin instance and the default limits.
    const otherBuild = await buildCdnCase(
      `export { actual } from ${JSON.stringify(otherUrl)};`,
      {},
    );

    expect(readCdnCaseValue(otherBuild.outputFiles?.[0]?.text ?? "")).toBe(42);

    // The stalled build then fails with one error for each import, and each names the limit.
    const errors = await stalledBuild;
    expect([...errors].sort()).toEqual(
      stalledUrls.map((url) => requestTimeoutError(url, 100)).sort(),
    );
  });

  it("gives each build its own request slots", async () => {
    // Each build can make one request at a time. With slots for the whole process, the second
    // build would wait for the first one, which never gets an answer.
    const stalledUrl = "https://stalls.example/only.js";
    let stalledRequests = 0;
    serve(
      Array.from({ length: TIMEOUT_ATTEMPTS }, () => ({
        url: stalledUrl,
        response: () => {
          stalledRequests += 1;
          return neverAnswers();
        },
      })),
    );
    const otherUrl = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([cdnBody(otherUrl, "export const actual = 42;")]);
    const limits = { concurrentRequests: 1, requestTimeout: 100 };

    const stalledBuild = readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(stalledUrl)};`, { limits }),
    );
    await vi.waitFor(() => expect(stalledRequests).toBe(1), { timeout: 5_000 });
    const otherBuild = await buildCdnCase(`export { actual } from ${JSON.stringify(otherUrl)};`, {
      limits,
    });

    expect(readCdnCaseValue(otherBuild.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(await stalledBuild).toEqual([requestTimeoutError(stalledUrl, 100)]);
  });
});

describe("limits.requestTimeout", () => {
  it("ends a response body that never ends, although each chunk arrives in time", async () => {
    // The limit is for the whole request. A limit on the time between two chunks would never
    // end this body.
    const url = "https://drips.example/module.js";
    serve(Array.from({ length: TIMEOUT_ATTEMPTS }, () => ({ url, response: neverEnds })));

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    expect(texts).toEqual([requestTimeoutError(url, 100)]);
  });

  it("ends the body of a package.json that never ends", async () => {
    const url = "https://unpkg.com/dep@1.0.0/package.json";
    serve(Array.from({ length: TIMEOUT_ATTEMPTS }, () => ({ url, response: neverEnds })));

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', {
        cdn: "unpkg",
        versions: { dep: "1.0.0" },
        limits: { requestTimeout: 100 },
      }),
    );

    expect(texts).toEqual([requestTimeoutError(url, 100)]);
  });

  it("counts an attempt that takes too long as failed, and tries again", async () => {
    const url = "https://slow-once.example/module.js";
    serve([{ url, response: neverAnswers }, cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
      limits: { requestTimeout: 100 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("tries a request that takes too long one more time, and not a third time", async () => {
    // Two routes: a third attempt would fail the ledger. A status such as 503, and a
    // connection that fails, still get three attempts.
    const url = "https://stalls.example/module.js";
    serve([
      { url, response: neverAnswers },
      { url, response: neverAnswers },
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    expect(texts).toEqual([requestTimeoutError(url, 100)]);
  });

  it("counts the attempts of each kind together: three attempts in all, and two that take too long", async () => {
    const url = "https://unpkg.com/dep@1.0.0/index.js";
    const overloaded = { url, response: () => new HttpResponse(null, { status: 503 }) };
    // An overloaded CDN, then two attempts that take too long: the second of them is the end.
    serve([overloaded, { url, response: neverAnswers }, { url, response: neverAnswers }]);

    const twoTimeouts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    expect(twoTimeouts).toEqual([requestTimeoutError(url, 100, "2 of 3")]);

    // Two failed connections use up two of the three attempts. The third takes too long, and
    // no fourth attempt follows.
    const failed = { url, response: () => HttpResponse.error() };
    serve([failed, failed, { url, response: neverAnswers }]);

    const oneTimeout = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    expect(oneTimeout).toEqual([requestTimeoutError(url, 100, "1 of 3")]);
  });

  it("still answers with the status when an overloaded CDN follows an attempt that took too long", async () => {
    const url = "https://unpkg.com/dep@1.0.0/index.js";
    const overloaded = { url, response: () => new HttpResponse(null, { status: 503 }) };
    serve([{ url, response: neverAnswers }, overloaded, overloaded]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    expect(texts).toEqual([`failed to load ${url}: 503`]);
  });

  it("gives each attempt the whole time again, after an overloaded CDN and after a failed connection", async () => {
    const url = "https://unpkg.com/dep@1.0.0/index.js";
    serve([
      { url, response: () => new HttpResponse(null, { status: 503 }) },
      { url, response: () => HttpResponse.error() },
      cdnBody(url, "export const actual = 42;"),
    ]);

    // The two waits between the attempts are 450 milliseconds, more than the limit.
    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
      limits: { requestTimeout: 200 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("covers the steps of a redirect and the body together", async () => {
    const url = "https://files.example/start.js";
    const finalUrl = "https://files.example/final.js";
    const redirectThenStall = [
      { url, response: () => HttpResponse.redirect(finalUrl, 302) },
      { url: finalUrl, response: neverEnds },
    ];
    serve(Array.from({ length: TIMEOUT_ATTEMPTS }, () => redirectThenStall).flat());

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 100 },
      }),
    );

    // The error names the URL of the request, not the URL of the step that stalled.
    expect(texts).toEqual([requestTimeoutError(url, 100)]);
  });
});

describe("limits.buildTimeout", () => {
  it("ends a request that is open when the time of the build is over, and does not try it again", async () => {
    // One route: a second attempt would fail the ledger.
    const url = "https://stalls.example/module.js";
    serve([{ url, response: neverAnswers }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, { limits: { buildTimeout: 100 } }),
    );

    expect(texts).toEqual([buildTimeoutError(url, 100)]);
  });

  it("is the deadline for the attempts of a request that times out", async () => {
    // The first attempt ends after 80 milliseconds. The wait before the second one ends at 230
    // milliseconds, after the deadline of the build. So one request is made, and the error
    // names the build, not the request.
    const url = "https://stalls.example/module.js";
    serve([{ url, response: neverAnswers }]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import ${JSON.stringify(url)};`, {
        limits: { requestTimeout: 80, buildTimeout: 200 },
      }),
    );

    expect(texts).toEqual([buildTimeoutError(url, 200)]);
  });

  it("fails a request that waits for a slot when the time of the build is over", async () => {
    // The build can make one request at a time. `stalled.js` holds that slot and gets no
    // answer. The `resolvePackage` hook names `waiting.js` only after that request was sent,
    // so `waiting.js` waits for the slot. No route serves it: it is never sent.
    //
    // esbuild resolves all imports of a file before it loads one of them. So the hook is asked
    // by `helper.js`, a file beside `stalled.js` that needs no request of its own: the probe
    // for `./helper` downloads it while the imports of `parent.js` resolve.
    const base = "https://stalls.example";
    let announceStalledRequest = () => {};
    const stalledRequest = new Promise<void>((resolve) => {
      announceStalledRequest = resolve;
    });
    serve([
      cdnBody(`${base}/parent.js`, 'import "./stalled.js"; import "./helper";'),
      cdnBody(`${base}/helper.js`, 'import "waiting";'),
      {
        url: `${base}/stalled.js`,
        response: () => {
          announceStalledRequest();
          return neverAnswers();
        },
      },
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(`import "${base}/parent.js";`, {
        limits: { buildTimeout: 300, concurrentRequests: 1 },
        async resolvePackage() {
          await stalledRequest;
          return { url: `${base}/waiting.js` };
        },
      }),
    );

    expect([...texts].sort()).toEqual([
      buildTimeoutError(`${base}/stalled.js`, 300),
      buildTimeoutError(`${base}/waiting.js`, 300),
    ]);
  });

  it("fails a request that starts after the time of the build is over, and sends nothing", async () => {
    // The hook answers after the deadline. No route serves the URL that it names.
    const lateUrl = "https://stalls.example/late.js";

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "late";', {
        limits: { buildTimeout: 50 },
        async resolvePackage() {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { url: lateUrl };
        },
      }),
    );

    expect(texts).toEqual([buildTimeoutError(lateUrl, 50)]);
  });

  it("does not end a build that completes in time", async () => {
    const url = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
      limits: { buildTimeout: 30_000 },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

// `limits.maxRequests`, `limits.maxResponseBytes`, `limits.maxTotalBytes`, and
// `limits.maxUrlLength`.
//
// Before these limits, one import could make the plugin send any number of requests, to hosts
// that a module names, and keep any number of bytes in memory. In a service that bundles code
// of its users, the user spends one line and the server spends its memory, its bandwidth, and
// its good name with the hosts that get the requests. Each limit is counted for one build in
// `src/core/network/cdn-fetch.ts`.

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
