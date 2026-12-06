import { createCdnFetcher } from "#core/network/fetch";
import { resolveRequestLimits } from "#core/network/limits";
import { resolveNetworkPolicy } from "#core/network/policy";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { expect, it, describe } from "vitest";

import { CDNImports } from "../../src/index";
import {
  buildCdnCase,
  buildCdnCaseFailure,
  readCdnCaseValue,
  readErrorTexts,
} from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp, cdnMissing } from "./cdn-http";

const serve = useCdnHttp();

const root = "https://unpkg.com/pkg@1.0.0";

const unpkg = { cdn: "unpkg", versions: { pkg: "1.0.0" } } as const;

const manifest = cdnManifest(`${root}/package.json`, {
  name: "pkg",
  version: "1.0.0",
  main: "./index.js",
});

function status(url: string, code: number) {
  return { url, response: () => new HttpResponse(null, { status: code }) };
}

// 500 is in the list because esm.sh answers "Storage error, please try again" for a build file
// that it serves a second later.
it.each([429, 500, 502, 503, 504])("retries a module request that answers %i", async (code) => {
  serve([
    manifest,
    status(`${root}/index.js`, code),
    cdnBody(`${root}/index.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("retries a module request whose connection fails", async () => {
  serve([
    manifest,
    { url: `${root}/index.js`, response: () => HttpResponse.error() },
    cdnBody(`${root}/index.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("retries a package.json request, so the entry is still selected from it", async () => {
  serve([
    status(`${root}/package.json`, 503),
    cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", main: "./lib/main.js" }),
    cdnBody(`${root}/lib/main.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("does not take an overloaded CDN for a missing file when it probes", async () => {
  serve([
    manifest,
    cdnBody(`${root}/index.js`, 'export { actual } from "./child";'),
    // Without the retry, the 503 would count as a miss and child/index.js would be loaded.
    status(`${root}/child.js`, 503),
    cdnBody(`${root}/child.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("retries a build file that esm.sh answers with a storage error", async () => {
  const entry = "https://esm.sh/pkg@1.0.0?target=es2022";
  const buildFile = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
  serve([
    cdnBody(entry, 'export * from "/pkg@1.0.0/es2022/pkg.mjs";'),
    // esm.sh sends the text "Storage error, please try again". The route has no body, because
    // MSW 2.15 never settles the cancellation of an intercepted response that has one.
    status(buildFile, 500),
    cdnBody(buildFile, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', {
    cdn: "esm",
    versions: { pkg: "1.0.0" },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("retries a package.json request that answers 500", async () => {
  serve([
    status(`${root}/package.json`, 500),
    cdnManifest(`${root}/package.json`, { name: "pkg", version: "1.0.0", main: "./lib/main.js" }),
    cdnBody(`${root}/lib/main.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("does not retry a module request that answers 404", async () => {
  serve([manifest, status(`${root}/index.js`, 404)]);
  await expect(buildCdnCase('export { actual } from "pkg";', unpkg)).rejects.toThrow("404");
});

// A build that the CDN cannot make also answers 500. It costs two more requests, then fails.
it.each([500, 503])(
  "gives up after three attempts that answer %i and reports that status",
  async (code) => {
    const failing = status(`${root}/index.js`, code);
    serve([manifest, failing, failing, failing]);
    await expect(buildCdnCase('export { actual } from "pkg";', unpkg)).rejects.toThrow(
      String(code),
    );
  },
);

// The ledger fails a test when a route is requested more or less often than it was served,
// so each file route below proves that the probe and the loader shared one request.

it("requests a file once when a probe finds it", async () => {
  serve([
    manifest,
    cdnBody(`${root}/index.js`, 'export { actual } from "./child";'),
    cdnBody(`${root}/child.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("requests each candidate once when an import and a require() name the same path", async () => {
  serve([
    manifest,
    cdnBody(
      `${root}/index.js`,
      'import { value } from "./lib"; export const actual = value + require("./lib").value;',
    ),
    // import tries .js, .mjs, .json; require() tries .js, .json, .node, .cjs. Both then find
    // lib/index.js, and the candidates they share are requested once.
    ...[".js", ".mjs", ".json", ".node", ".cjs"].map((extension) =>
      cdnMissing(`${root}/lib${extension}`),
    ),
    cdnBody(`${root}/lib/index.js`, "exports.value = 21;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg, { platform: "node" });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("resolves imports of a probed file against the URL it was redirected to", async () => {
  serve([
    manifest,
    cdnBody(`${root}/index.js`, 'export { actual } from "./feature";'),
    {
      url: `${root}/feature.js`,
      response: () => HttpResponse.redirect(`${root}/dist/feature.js`, 302),
    },
    cdnBody(`${root}/dist/feature.js`, 'export { actual } from "./value.js";'),
    cdnBody(`${root}/dist/value.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("chooses the loader of a probed file from its own URL", async () => {
  serve([
    manifest,
    cdnBody(`${root}/index.js`, 'import data from "./data"; export const actual = data.value;'),
    cdnMissing(`${root}/data.js`),
    cdnMissing(`${root}/data.mjs`),
    cdnBody(`${root}/data.json`, '{"value":42}'),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("probes and downloads again for each rebuild of one context", async () => {
  const routes = (value: number) => [
    manifest,
    cdnBody(`${root}/index.js`, 'export { actual } from "./child";'),
    cdnBody(`${root}/child.js`, `export const actual = ${value};`),
  ];
  const builder = await context({
    stdin: { contents: 'export { actual } from "pkg";' },
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    write: false,
    // The cache is off: this test checks that a rebuild starts from no state of the build before,
    // and its request ledger proves it with a request for every file.
    // Each build also serves another body for the same exact version, which no CDN does.
    plugins: [CDNImports({ ...unpkg, cache: false })],
  });
  try {
    serve(routes(1));
    const first = await builder.rebuild();
    expect(readCdnCaseValue(first.outputFiles?.[0]?.text ?? "")).toBe(1);
    serve.verify();

    serve(routes(2));
    const second = await builder.rebuild();
    expect(readCdnCaseValue(second.outputFiles?.[0]?.text ?? "")).toBe(2);
  } finally {
    await builder.dispose();
  }
});

describe("the fetcher's answers in one build", () => {
  function createFetcher() {
    return createCdnFetcher(resolveNetworkPolicy(undefined), resolveRequestLimits(undefined));
  }

  it("answers each caller of one URL with one request, whatever the status", async () => {
    const fetcher = createFetcher();
    fetcher.startBuild();
    serve([cdnBody(`${root}/index.js`, "export {};"), cdnMissing(`${root}/missing.js`)]);
    const found = await Promise.all([
      fetcher.fetch(`${root}/index.js`),
      fetcher.fetch(`${root}/index.js`, { errorBody: false }),
    ]);
    expect(found[0]).toBe(found[1]);
    for (let request = 0; request < 2; request++) {
      expect((await fetcher.fetch(`${root}/missing.js`, { errorBody: false })).status).toBe(404);
    }
  });

  it("requests a failed answer again for a caller that wants its body", async () => {
    const fetcher = createFetcher();
    fetcher.startBuild();
    serve([cdnMissing(`${root}/missing.js`), cdnMissing(`${root}/missing.js`)]);
    await fetcher.fetch(`${root}/missing.js`, { errorBody: false });
    expect((await fetcher.fetch(`${root}/missing.js`)).status).toBe(404);
    // The answer with its body now serves both kinds of caller.
    expect((await fetcher.fetch(`${root}/missing.js`, { errorBody: false })).status).toBe(404);
  });

  it("asks again in the next build", async () => {
    const fetcher = createFetcher();
    serve([cdnBody(`${root}/index.js`, "export {};"), cdnBody(`${root}/index.js`, "export {};")]);
    for (let build = 0; build < 2; build++) {
      fetcher.startBuild();
      await fetcher.fetch(`${root}/index.js`);
    }
  });
});

describe("the search for an omitted extension when the CDN fails", () => {
  // Only a 404 or 410 says that a file does not exist. After a 503 or a lost connection the next
  // candidate could be another file, or a package of another name.
  it.each([
    ["a 503 on every attempt", () => new HttpResponse(null, { status: 503 })],
    ["a lost connection on every attempt", () => HttpResponse.error()],
  ])("fails the build after %s, and does not pick the next candidate", async (_name, answer) => {
    const failing = { url: `${root}/util.js`, response: answer };
    serve([manifest, failing, failing, failing]);
    const failure = await context({
      stdin: { contents: 'import "pkg/util";' },
      bundle: true,
      write: false,
      logLevel: "silent",
      plugins: [CDNImports(unpkg)],
    }).then(async (builder) => {
      try {
        return await builder.rebuild().then(
          () => undefined,
          (error: { errors: { text: string }[] }) => error.errors.map(({ text }) => text),
        );
      } finally {
        await builder.dispose();
      }
    });
    expect(failure).toEqual([expect.stringContaining(`${root}/util.js`)]);
  });
});

it("loads an import with an uppercase scheme as the URL that it is", async () => {
  serve([cdnBody("https://esm.sh/x@1.0.0", "export const actual = 42;")]);
  const result = await buildCdnCase('export { actual } from "HTTPS://esm.sh/x@1.0.0";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("names the plugin in the User-Agent header of each request", async () => {
  // esm.sh serves a JSON file as a JavaScript module to the User-Agent of Node's fetch.
  const userAgents: string[] = [];
  serve([
    {
      url: "https://esm.sh/x@1.0.0",
      response: () => new HttpResponse("export const actual = 42;"),
    },
  ]);
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    userAgents.push(new Headers(init?.headers).get("user-agent") ?? "");
    return original(input, init);
  }) as typeof fetch;
  try {
    const result = await buildCdnCase('export { actual } from "https://esm.sh/x@1.0.0";', unpkg);
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  } finally {
    globalThis.fetch = original;
  }
  expect(userAgents).toEqual(["esbuild-plugin-cdn-imports"]);
});

it("does not expand a dynamic require() in a CDN module against the working directory", async () => {
  // Without a directory for the module, esbuild expanded require("./" + name) against the
  // current directory and bundled its files: here the files of this repository.
  serve([cdnBody(`${root}/dynamic.js`, 'module.exports = require("./" + globalThis.name);')]);
  const failure = await buildCdnCaseFailure(`import "${root}/dynamic.js";`, unpkg, {
    platform: "node",
    format: "esm",
  });
  expect(readErrorTexts(failure)).toEqual(['Could not resolve require("./**/*")']);
});
