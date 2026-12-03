import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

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
