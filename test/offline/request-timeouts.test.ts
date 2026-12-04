import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

// `limits.requestTimeout`, `limits.buildTimeout`, and the request slots of a build.
//
// Before these limits, a request had no timeout, and all builds of a process shared 24 request
// slots. One build with 24 requests that got no answer stopped the requests of every other
// build, and a response body that never ended kept its build waiting for ever. Now each attempt
// of a request has a time limit for its redirects, headers, and body, and the slots belong to
// one build (`src/cdn-fetch.ts`).
//
// The tests use limits of some tens of milliseconds and assert only what must happen, not how
// fast. An attempt that takes too long is tried one more time, after 150 milliseconds.
const serve = useCdnHttp();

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
