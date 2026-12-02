import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const root = "https://unpkg.com/pkg@1.0.0";
const unpkg = { cdn: "unpkg", versions: { pkg: "1.0.0" } } as const;

function pkgManifest(imports: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return cdnManifest(`${root}/package.json`, {
    name: "pkg",
    version: "1.0.0",
    main: "./index.js",
    imports,
    ...extra,
  });
}

it("resolves a #name import to a file of the importing package", async () => {
  serve([
    pkgManifest({ "#styles": "./vendor/styles/index.js" }),
    cdnBody(`${root}/index.js`, 'export { actual } from "#styles";'),
    cdnBody(`${root}/vendor/styles/index.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it.each([
  { platform: "browser", file: "browser.js" },
  { platform: "node", file: "node.js" },
] as const)("selects the $platform condition of a #name import", async ({ platform, file }) => {
  serve([
    pkgManifest({ "#platform": { node: "./lib/node.js", default: "./lib/browser.js" } }),
    cdnBody(`${root}/index.js`, 'export { actual } from "#platform";'),
    cdnBody(`${root}/lib/${file}`, `export const actual = ${JSON.stringify(file)};`),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg, { platform });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(file);
});

it("selects the require condition of a #name import for require()", async () => {
  serve([
    pkgManifest({ "#impl": { require: "./impl.cjs", default: "./impl.mjs" } }),
    cdnBody(`${root}/index.js`, 'exports.actual = require("#impl").value;'),
    cdnBody(`${root}/impl.cjs`, 'module.exports = { value: "cjs" };'),
  ]);
  const result = await buildCdnCase('export const actual = require("pkg").actual;', unpkg, {
    platform: "node",
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("cjs");
});

it("resolves a wildcard #name import", async () => {
  serve([
    pkgManifest({ "#internal/*": "./src/internal/*.js" }),
    cdnBody(`${root}/index.js`, 'export { actual } from "#internal/math/add";'),
    cdnBody(`${root}/src/internal/math/add.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("resolves a #name import that names another package at its declared version", async () => {
  serve([
    pkgManifest({ "#dep": "dep/feature" }, { dependencies: { dep: "^2.0.0" } }),
    cdnBody(`${root}/index.js`, 'export { actual } from "#dep";'),
    cdnManifest(new URL("https://unpkg.com/dep@^2.0.0/package.json").href, {
      name: "dep",
      version: "2.3.0",
      exports: { "./feature": "./dist/feature.js" },
    }),
    cdnBody("https://unpkg.com/dep@2.3.0/dist/feature.js", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg";', unpkg);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("rejects a #name import that the package does not declare", async () => {
  serve([
    pkgManifest({ "#known": "./known.js" }),
    cdnBody(`${root}/index.js`, 'export { actual } from "#missing";'),
  ]);
  await expect(buildCdnCase('export { actual } from "pkg";', unpkg)).rejects.toThrow(
    "Cannot resolve #missing in pkg",
  );
});

it("rejects a #name import inside a module that was imported by URL", async () => {
  const url = "https://unpkg.com/pkg@1.0.0/index.js";
  serve([cdnBody(url, 'export { actual } from "#styles";')]);
  await expect(buildCdnCase(`export { actual } from "${url}";`, unpkg)).rejects.toThrow(
    "its importer is not a file of an npm package",
  );
});
