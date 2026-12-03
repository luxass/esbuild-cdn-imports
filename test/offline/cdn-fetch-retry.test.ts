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

function status(url: string, code: number, method: "GET" | "HEAD" = "GET") {
  return { method, url, response: () => new HttpResponse(null, { status: code }) };
}

it.each([429, 502, 503, 504])("retries a module request that answers %i", async (code) => {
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
    status(`${root}/child.js`, 503, "HEAD"),
    { method: "HEAD", url: `${root}/child.js`, response: () => new HttpResponse(null) },
    cdnBody(`${root}/child.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it.each([404, 500])("does not retry a module request that answers %i", async (code) => {
  serve([manifest, status(`${root}/index.js`, code)]);
  await expect(buildCdnCase('export { actual } from "pkg";', unpkg)).rejects.toThrow(String(code));
});

it("gives up after three attempts and reports the last status", async () => {
  const unavailable = status(`${root}/index.js`, 503);
  serve([manifest, unavailable, unavailable, unavailable]);
  await expect(buildCdnCase('export { actual } from "pkg";', unpkg)).rejects.toThrow("503");
});
