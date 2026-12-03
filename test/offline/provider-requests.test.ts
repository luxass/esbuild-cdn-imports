import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const moduleSource = 'export { actual } from "pkg/feature";';

it("uses esm.sh build settings as query parameters on the npm subpath without rewriting emitted URLs", async () => {
  serve([
    cdnBody(
      "https://esm.sh/pkg@1.2.3/feature?deps=dep%402&alias=dep%3Aother&bundle=false&dev=true&target=es2022&conditions=browser%2Ccustom&external=react",
      'export { actual } from "/pkg@1.2.3/es2022/feature.mjs?provider=one";',
    ),
    cdnBody(
      "https://esm.sh/pkg@1.2.3/es2022/feature.mjs?provider=one",
      "export const actual = 42;",
    ),
  ]);
  const result = await buildCdnCase(moduleSource, {
    cdn: "esm",
    versions: { pkg: "1.2.3" },
    build: {
      deps: ["dep@2"],
      alias: { dep: "other" },
      bundle: "no-bundle",
      dev: true,
      external: ["react"],
      target: "es2022",
      conditions: ["browser", "custom"],
    },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it('requests a standalone esm.sh build for bundle: "bundle"', async () => {
  serve([
    cdnBody(
      "https://esm.sh/pkg@1.2.3/feature?standalone=true&target=es2022",
      "export const actual = 42;",
    ),
  ]);
  const result = await buildCdnCase(moduleSource, {
    versions: { pkg: "1.2.3" },
    build: { bundle: "bundle" },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("puts esm.sh external-all in the URL path", async () => {
  serve([
    // The manifest request has no build settings: neither the "*" mark nor a query.
    cdnManifest("https://esm.sh/pkg@latest/package.json", { name: "pkg", version: "1.2.3" }),
    cdnBody("https://esm.sh/*pkg@1.2.3/feature?target=es2022", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(moduleSource, { cdn: "esm", build: { external: true } });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("uses the transformed UNPKG host and its canonical query", async () => {
  serve([
    // esm.unpkg.com builds import each other by exact version, so the tag is resolved first.
    cdnManifest("https://unpkg.com/pkg@latest/package.json", { name: "pkg", version: "1.2.3" }),
    cdnBody(
      "https://esm.unpkg.com/pkg@1.2.3/feature?conditions=custom&deps=dep%402&dev=&external=react&target=node",
      "export const actual = 42;",
    ),
  ]);
  const result = await buildCdnCase(moduleSource, {
    cdn: "unpkg",
    mode: "cdn-build",
    build: {
      conditions: ["custom"],
      target: "node",
      dev: true,
      deps: ["dep@2"],
      external: ["react"],
    },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

// Replaces the test of the removed provider-selected mode, in which UNPKG chose the file for
// `?conditions=custom`. The plugin now selects the file from `exports` with esbuild's conditions.
it("selects the published UNPKG file with esbuild's conditions and sends no query", async () => {
  serve([
    cdnManifest("https://unpkg.com/pkg@latest/package.json", {
      name: "pkg",
      version: "1.2.3",
      exports: { "./feature": { custom: "./custom.js", default: "./default.js" } },
    }),
    cdnBody("https://unpkg.com/pkg@1.2.3/custom.js", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(
    moduleSource,
    { cdn: "unpkg", mode: "published" },
    { conditions: ["custom"] },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("ignores build settings for published UNPKG files", async () => {
  serve([
    cdnManifest("https://unpkg.com/pkg@latest/package.json", { name: "pkg", version: "1.2.3" }),
    cdnBody("https://unpkg.com/pkg@1.2.3/feature.js", "export const actual = 42;"),
  ]);
  // UNPKG's auto mode is published files, so `build` only applies where a package asks for a build.
  const result = await buildCdnCase(moduleSource, {
    cdn: "unpkg",
    build: { target: "node", conditions: ["custom"], dev: true },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

// Replaces the test of `cdnOptions: { cdn: "esm", raw: true }`, in which esm.sh chose the file.
it("requests published esm.sh files with ?raw and the manifest without it", async () => {
  serve([
    cdnManifest("https://esm.sh/pkg@latest/package.json", { name: "pkg", version: "1.2.3" }),
    cdnBody("https://esm.sh/pkg@1.2.3/feature.js?raw=true", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(moduleSource, { cdn: "esm", mode: "published" });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("keeps plugin exclusions and esbuild externals separate from CDN external settings", async () => {
  serve([
    cdnBody(
      "https://esm.sh/pkg@1.2.3/feature?target=es2022&external=react",
      'export { useState } from "react";',
    ),
  ]);
  const result = await buildCdnCase(
    'export * from "pkg/feature"; export * from "local/feature";',
    { exclude: ["local"], cdn: "esm", versions: { pkg: "1.2.3" }, build: { external: ["react"] } },
    { format: "esm", external: ["react", "local"] },
  );
  expect(Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports)).toEqual(
    [
      { path: "react", kind: "import-statement", external: true },
      { path: "local/feature", kind: "import-statement", external: true },
    ],
  );
});
