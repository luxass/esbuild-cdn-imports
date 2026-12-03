import { expect, it } from "vitest";

import type { CdnRequestOptions } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const moduleSource = 'export { actual } from "pkg/feature";';

it("uses esm.sh opt-in query parameters on the npm subpath without rewriting emitted URLs", async () => {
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
    versions: { pkg: "1.2.3" },
    cdnOptions: {
      cdn: "esm",
      deps: ["dep@2"],
      alias: { dep: "other" },
      bundle: "no-bundle",
      dev: true,
      external: ["react"],
      esbuild: { target: "es2022", conditions: ["browser", "custom"] },
    },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("puts esm.sh external-all in the URL path", async () => {
  serve([cdnBody("https://esm.sh/*pkg@latest/feature", "export const actual = 42;")]);
  const result = await buildCdnCase(moduleSource, { cdnOptions: { cdn: "esm", external: true } });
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
    cdnOptions: {
      cdn: "unpkg",
      conditions: ["custom"],
      esm: { target: "node", dev: true, deps: ["dep@2"], external: ["react"] },
    },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("keeps UNPKG raw unless an ESM transform was requested", async () => {
  serve([
    cdnManifest("https://unpkg.com/pkg@latest/package.json", { name: "pkg" }),
    cdnBody("https://unpkg.com/pkg@latest/feature?conditions=custom", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(moduleSource, {
    cdnOptions: { cdn: "unpkg", conditions: ["custom"] },
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("supports esm.sh raw requests without giving metadata a transform query", async () => {
  serve([
    cdnManifest("https://esm.sh/pkg@latest/package.json", { name: "pkg" }),
    cdnBody("https://esm.sh/pkg@latest/feature?raw=true", "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(moduleSource, { cdnOptions: { cdn: "esm", raw: true } });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("keeps plugin exclusions and esbuild externals separate from CDN external settings", async () => {
  serve([
    cdnBody(
      "https://esm.sh/pkg@latest/feature?external=react",
      'export { useState } from "react";',
    ),
  ]);
  const result = await buildCdnCase(
    'export * from "pkg/feature"; export * from "local/feature";',
    { exclude: ["local"], cdnOptions: { cdn: "esm", external: ["react"] } },
    { format: "esm", external: ["react", "local"] },
  );
  expect(Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports)).toEqual(
    [
      { path: "react", kind: "import-statement", external: true },
      { path: "local/feature", kind: "import-statement", external: true },
    ],
  );
});

it("rejects mismatched CDN options before a build starts", () => {
  expect(() => CDNImports({ cdn: "jsdelivr", cdnOptions: { cdn: "esm", external: true } })).toThrow(
    "do not match jsdelivr",
  );
});

it("rejects raw mode mixed with transform parameters from JavaScript callers", async () => {
  const invalid = {
    cdn: "unpkg",
    esm: { raw: true, target: "node" },
  } as unknown as CdnRequestOptions;
  await expect(buildCdnCase(moduleSource, { cdnOptions: invalid })).rejects.toThrow(
    "raw mode cannot be combined with target",
  );
});
