import { describe, expect, it } from "vitest";

import { declaresNoSideEffects } from "../../src/core/packages/package-entries";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const base = "https://unpkg.com/pkg@1.2.3";

it.each([
  { platform: "browser", path: "browser.mjs", options: {} },
  { platform: "node", path: "node.mjs", options: {} },
  { platform: "browser", path: "custom.mjs", options: { conditions: ["fixture"] } },
] as const)("picks the exported $path entry for $platform", async ({ platform, path, options }) => {
  serve([
    cdnManifest(`${base}/package.json`, {
      name: "pkg",
      exports: {
        ".": {
          fixture: "./custom.mjs",
          browser: "./browser.mjs",
          node: "./node.mjs",
          default: "./fallback.mjs",
        },
      },
    }),
    cdnBody(`${base}/${path}`, `export const actual = ${JSON.stringify(path)};`),
  ]);
  const result = await buildCdnCase(
    'export { actual } from "pkg@1.2.3";',
    { cdn: "unpkg" },
    { platform, conditions: options.conditions ? [...options.conditions] : undefined },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(path);
});

it("selects a legacy CommonJS main even if the package also has a module entry", async () => {
  serve([
    cdnManifest(`${base}/package.json`, {
      name: "pkg",
      main: "./legacy.cjs",
      module: "./legacy.mjs",
    }),
    cdnBody(`${base}/legacy.cjs`, "module.exports = { actual: 42 };"),
  ]);
  const result = await buildCdnCase('export const actual = require("pkg@1.2.3").actual;', {
    cdn: "unpkg",
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("keeps a legacy deep import and does not redirect to main", async () => {
  serve([
    cdnManifest(`${base}/package.json`, { name: "pkg", main: "./main.cjs" }),
    cdnBody(`${base}/feature.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg@1.2.3/feature.js";', {
    cdn: "unpkg",
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("loads index.js, as npm does, when there are no entry fields", async () => {
  serve([
    cdnManifest(`${base}/package.json`, { name: "pkg" }),
    cdnBody(`${base}/index.js`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase('export { actual } from "pkg@1.2.3";', { cdn: "unpkg" });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it.each(["import", "require"] as const)("replaces wildcard exports for %s", async (kind) => {
  const extension = kind === "require" ? "cjs" : "mjs";
  serve([
    cdnManifest(`${base}/package.json`, {
      name: "pkg",
      exports: { "./features/*": { import: "./esm/*.mjs", require: "./cjs/*.cjs" } },
    }),
    cdnBody(
      `${base}/${kind === "require" ? "cjs" : "esm"}/math/basic.${extension}`,
      kind === "require" ? "module.exports = { actual: 42 };" : "export const actual = 42;",
    ),
  ]);
  const source =
    kind === "require"
      ? 'export const actual = require("pkg@1.2.3/features/math/basic").actual;'
      : 'export { actual } from "pkg@1.2.3/features/math/basic";';
  const result = await buildCdnCase(source, { cdn: "unpkg" });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("does not fall back to a file denied by the exports map", async () => {
  serve([cdnManifest(`${base}/package.json`, { name: "pkg", exports: { "./private": null } })]);
  await expect(buildCdnCase('import "pkg@1.2.3/private";', { cdn: "unpkg" })).rejects.toThrow(
    "Cannot resolve pkg/private",
  );
});

it("uses the raw parent manifest's dependency version even through a relative child", async () => {
  const dependency = "https://unpkg.com/dep@0.8.0";
  serve([
    cdnManifest(`${base}/package.json`, {
      name: "pkg",
      main: "./parent.cjs",
      dependencies: { dep: "0.8.0" },
    }),
    cdnBody(`${base}/parent.cjs`, 'module.exports = require("./child.cjs");'),
    cdnBody(`${base}/child.cjs`, 'module.exports = require("dep");'),
    cdnManifest(`${dependency}/package.json`, { name: "dep", main: "./index.cjs" }),
    cdnBody(`${dependency}/index.cjs`, "module.exports = { actual: 42 };"),
  ]);
  const result = await buildCdnCase('export const actual = require("pkg@1.2.3").actual;', {
    cdn: "unpkg",
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

describe("declaresNoSideEffects", () => {
  const manifest = (sideEffects: unknown) => ({ name: "pkg", sideEffects });

  it.each([
    { sideEffects: false, file: "lib/index.js", expected: true },
    { sideEffects: true, file: "lib/index.js", expected: false },
    { sideEffects: undefined, file: "lib/index.js", expected: false },
    { sideEffects: "lib/index.js", file: "lib/index.js", expected: false },
    { sideEffects: [], file: "lib/index.js", expected: true },
    { sideEffects: ["./lib/index.js"], file: "lib/index.js", expected: false },
    { sideEffects: ["lib/index.js"], file: "lib/index.js", expected: false },
    { sideEffects: ["./lib/index.js"], file: "lib/other.js", expected: true },
    // An entry with no slash matches a file of that name in any directory.
    { sideEffects: ["index.js"], file: "lib/deep/index.js", expected: false },
    { sideEffects: ["*.css"], file: "dist/style.css", expected: false },
    { sideEffects: ["*.css"], file: "dist/style.js", expected: true },
    // "*" stays in one directory, and "**" crosses directories.
    { sideEffects: ["./lib/*.js"], file: "lib/a.js", expected: false },
    { sideEffects: ["./lib/*.js"], file: "lib/deep/a.js", expected: true },
    { sideEffects: ["./lib/**/*.js"], file: "lib/a.js", expected: false },
    { sideEffects: ["./lib/**/*.js"], file: "lib/deep/er/a.js", expected: false },
    { sideEffects: ["./lib/**"], file: "lib/deep/a.js", expected: false },
    { sideEffects: ["./lib/?.js"], file: "lib/a.js", expected: false },
    { sideEffects: ["./lib/?.js"], file: "lib/ab.js", expected: true },
    // A dot in an entry is a dot, and an entry that is no string says nothing.
    { sideEffects: ["./lib/a.js"], file: "lib/aXjs", expected: true },
    { sideEffects: [42, null], file: "lib/a.js", expected: true },
  ])(
    "reads sideEffects: $sideEffects for $file as $expected",
    ({ sideEffects, file, expected }) => {
      expect(declaresNoSideEffects(manifest(sideEffects), file)).toBe(expected);
    },
  );
});
