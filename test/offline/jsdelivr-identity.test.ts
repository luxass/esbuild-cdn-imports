import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();
const origin = "https://cdn.jsdelivr.net";
const version = "10.26.9";
const packagePath = `/npm/preact@${version}`;
const packageUrl = `${origin}${packagePath}`;
const rootTransform = `${packageUrl}/+esm`;
const moduleEntry = "dist/preact.module.js";
const hooksEntry = "hooks/dist/hooks.module.js";
const manifest = {
  name: "preact",
  version,
  module: `./${moduleEntry}`,
  exports: { ".": { import: `./${moduleEntry}` }, "./hooks": `./${hooksEntry}` },
};
const jsdelivr = { cdn: "jsdelivr", versions: { preact: version } } as const;
const bareImport = 'export { actual } from "preact";';

function jsdelivrBundle(sourcePath: string, contents: string) {
  return `/**
 * Bundled by jsDelivr using Rollup v4.34.8 and esbuild v0.25.0
 * Original file: ${sourcePath}
 */
${contents}`;
}

it("shares the verified jsDelivr root module between bare Preact and transformed hooks", async () => {
  serve([
    cdnManifest(`${packageUrl}/package.json`, manifest),
    // The request ledger counts the probe and module load together: one GET.
    cdnBody(
      rootTransform,
      jsdelivrBundle(
        `${packagePath}/${moduleEntry}`,
        `export const options = {};
         export function render() { return options.beforeRender?.(); }`,
      ),
    ),
    cdnBody(
      `${packageUrl}/${hooksEntry}/+esm`,
      jsdelivrBundle(
        `${packagePath}/${hooksEntry}`,
        `import { options } from "${packagePath}/+esm";
         export function installHook(hook) { options.beforeRender = hook; }`,
      ),
    ),
  ]);
  const result = await buildCdnCase(
    `import { render } from "preact";
     import { installHook } from "preact/hooks";
     installHook(() => 42);
     export const actual = render();`,
    jsdelivr,
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
  expect(inputs).toContain(`cdn-imports:${rootTransform}`);
  expect(inputs).toHaveLength(2);
});

const rootSource = 'export const actual = "root transform";';
const fileSource = 'export const actual = "file transform";';

it.each([
  {
    proof: "a different source file",
    response: cdnBody(rootTransform, jsdelivrBundle(`${packagePath}/dist/preact.js`, rootSource)),
  },
  {
    proof: "a different source version",
    response: cdnBody(
      rootTransform,
      jsdelivrBundle(`/npm/preact@10.26.8/${moduleEntry}`, rootSource),
    ),
  },
  {
    proof: "no banner",
    response: cdnBody(rootTransform, rootSource),
  },
  {
    proof: "an Original file comment without the jsDelivr marker",
    response: cdnBody(
      rootTransform,
      `/**\n * Original file: ${packagePath}/${moduleEntry}\n */\n${rootSource}`,
    ),
  },
  {
    proof: "a banner after the source",
    response: cdnBody(
      rootTransform,
      `${rootSource}\n${jsdelivrBundle(`${packagePath}/${moduleEntry}`, "")}`,
    ),
  },
  {
    proof: "a redirect to another host",
    response: {
      url: rootTransform,
      response: () => HttpResponse.redirect(`https://unpkg.com${packagePath}/+esm`, 302),
    },
  },
])("uses the file transform when the jsDelivr root probe gives $proof", async ({ response }) => {
  serve([
    cdnManifest(`${packageUrl}/package.json`, manifest),
    response,
    cdnBody(`${packageUrl}/${moduleEntry}/+esm`, fileSource),
  ]);
  const result = await buildCdnCase(bareImport, jsdelivr);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("file transform");
});

it.each([
  { mode: "raw browser", platform: "browser", useJsdelivrEsm: false, suffix: "" },
  { mode: "transformed Node", platform: "node", useJsdelivrEsm: true, suffix: "/+esm" },
] as const)("skips the jsDelivr root probe for $mode imports", async (testCase) => {
  const { platform, useJsdelivrEsm, suffix } = testCase;
  serve([
    cdnManifest(`${packageUrl}/package.json`, manifest),
    cdnBody(`${packageUrl}/${moduleEntry}${suffix}`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(bareImport, { ...jsdelivr, useJsdelivrEsm }, { platform });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

const browserEntry = "dist/preact.browser.js";
it.each([
  {
    reason: "browser exports select a different entry than module",
    metadata: {
      ...manifest,
      exports: { ".": { browser: `./${browserEntry}`, import: `./${moduleEntry}` } },
    },
    entry: browserEntry,
  },
  {
    reason: "the manifest has no module field",
    metadata: { name: manifest.name, version, exports: manifest.exports },
    entry: moduleEntry,
  },
])("skips the jsDelivr root probe when $reason", async ({ metadata, entry }) => {
  serve([
    cdnManifest(`${packageUrl}/package.json`, metadata),
    cdnBody(`${packageUrl}/${entry}/+esm`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(bareImport, jsdelivr);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("skips the jsDelivr root probe for a moving version even if the manifest has an exact version", async () => {
  const movingUrl = `${origin}/npm/preact@latest`;
  serve([
    cdnManifest(`${movingUrl}/package.json`, manifest),
    cdnBody(`${movingUrl}/${moduleEntry}/+esm`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(bareImport, { cdn: "jsdelivr" });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("skips the jsDelivr root probe when a deep import selects the module entry", async () => {
  serve([
    cdnManifest(`${packageUrl}/package.json`, {
      ...manifest,
      exports: { ...manifest.exports, [`./${moduleEntry}`]: `./${moduleEntry}` },
    }),
    cdnBody(`${packageUrl}/${moduleEntry}/+esm`, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(`export { actual } from "preact/${moduleEntry}";`, jsdelivr);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it.each([
  { kind: "raw file", url: `${packageUrl}/${moduleEntry}` },
  { kind: "transformed file", url: `${packageUrl}/${moduleEntry}/+esm` },
  { kind: "transformed root", url: rootTransform },
])("loads an explicit jsDelivr $kind URL as written", async ({ url }) => {
  serve([cdnBody(url, "export const actual = 42;")]);
  const result = await buildCdnCase(`export { actual } from "${url}";`, jsdelivr);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  expect(Object.keys(result.metafile?.inputs ?? {})).toContain(`cdn-imports:${url}`);
});
