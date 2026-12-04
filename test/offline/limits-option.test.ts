import type { BuildContext } from "esbuild";
import { build, context } from "esbuild";
import { HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { resolveCdnImportsOptions } from "../../src/plugin-options";
import { DEFAULT_REQUEST_LIMITS, resolveRequestLimits } from "../../src/request-limits";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

// The `limits` option: its defaults, the values that it accepts, and that each limit belongs
// to one build. `request-count-and-size-limits.test.ts`, `request-timeouts.test.ts`, and
// `redirect-steps.test.ts` have the tests of each limit.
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
      'Unknown key in the "limits" option: "maxRequest". Use "requestTimeout", "buildTimeout", "maxRequests", "maxResponseBytes", "maxTotalBytes", "maxUrlLength", "maxRedirects", "concurrentRequests".',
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
