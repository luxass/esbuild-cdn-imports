import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";
import { describePackageExports } from "./package-exports-cases";

const serve = useCdnHttp();

describePackageExports(
  "jsDelivr transformed import and raw require",
  {
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr" },
    providerBuilds: { suffix: "/+esm", pinsExactVersion: true },
  },
  serve,
);

// The require cases build for Node. In auto mode the platform already selects published files
// there, so this run proves that a requested build still leaves require() to published files.
describePackageExports(
  'jsDelivr transformed import and raw require with mode: "cdn-build"',
  {
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", mode: "cdn-build" },
    providerBuilds: { suffix: "/+esm", pinsExactVersion: true },
  },
  serve,
);

describePackageExports(
  "jsDelivr raw packages",
  {
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", mode: "published" },
  },
  serve,
);

it("keeps nested CommonJS raw when jsDelivr transformation is enabled", async () => {
  const parent = "https://cdn.jsdelivr.net/npm/parent@1";
  const dep = "https://cdn.jsdelivr.net/npm/dep@2";
  serve([
    cdnManifest(`${parent}/package.json`, {
      name: "parent",
      main: "./index.cjs",
      dependencies: { dep: "2" },
    }),
    cdnBody(`${parent}/index.cjs`, 'module.exports = require("dep");'),
    cdnManifest(`${dep}/package.json`, { name: "dep", main: "./index.cjs" }),
    cdnBody(`${dep}/index.cjs`, "module.exports = { actual: 42 };"),
  ]);
  const result = await buildCdnCase(
    'export const actual = require("parent@1").actual;',
    // Auto mode selects published files for a Node build anyway; the test is about a build.
    { cdn: "jsdelivr", mode: "cdn-build" },
    { platform: "node" },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});
