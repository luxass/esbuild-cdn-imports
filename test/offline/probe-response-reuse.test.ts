import { context } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { createCdnFetcher } from "../../src/cdn-fetch";
import { CDNImports } from "../../src/index";
import { resolveNetworkPolicy } from "../../src/network-policy";
import { resolveRequestLimits } from "../../src/request-limits";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The ledger fails a test when a route is requested more or less often than it was served,
// so each file route below proves that the probe and the loader shared one request.
const serve = useCdnHttp();
const root = "https://unpkg.com/pkg@1.0.0";
const unpkg = { cdn: "unpkg", versions: { pkg: "1.0.0" } } as const;
const manifest = cdnManifest(`${root}/package.json`, {
  name: "pkg",
  version: "1.0.0",
  main: "./index.js",
});
const missing = (url: string) => ({ url, response: () => new HttpResponse(null, { status: 404 }) });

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
      missing(`${root}/lib${extension}`),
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
    missing(`${root}/data.js`),
    missing(`${root}/data.mjs`),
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
    serve([cdnBody(`${root}/index.js`, "export {};"), missing(`${root}/missing.js`)]);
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
    serve([missing(`${root}/missing.js`), missing(`${root}/missing.js`)]);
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
