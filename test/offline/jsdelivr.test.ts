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
    providerBuilds: { suffix: "/+esm" },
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
    providerBuilds: { suffix: "/+esm" },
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
  const npm = "https://cdn.jsdelivr.net/npm";
  serve([
    // The ranges "1" and "2" are read from the manifests, and the files have exact versions.
    cdnManifest(`${npm}/parent@1/package.json`, {
      name: "parent",
      version: "1.0.0",
      main: "./index.cjs",
      dependencies: { dep: "2" },
    }),
    cdnBody(`${npm}/parent@1.0.0/index.cjs`, 'module.exports = require("dep");'),
    cdnManifest(`${npm}/dep@2/package.json`, {
      name: "dep",
      version: "2.0.0",
      main: "./index.cjs",
    }),
    cdnBody(`${npm}/dep@2.0.0/index.cjs`, "module.exports = { actual: 42 };"),
  ]);
  const result = await buildCdnCase(
    'export const actual = require("parent@1").actual;',
    // Auto mode selects published files for a Node build anyway; the test is about a build.
    { cdn: "jsdelivr", mode: "cdn-build" },
    { platform: "node" },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});
