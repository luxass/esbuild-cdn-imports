import { pathToFileURL } from "node:url";

import type { BuildOptions } from "esbuild";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import {
  buildErrors,
  cdnInput,
  cdnModuleIds,
  featureBuildOptions,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import { modeOptions, publishedFiles, publishedPackage, unpkg } from "./synthetic-cdn-packages";
import { syntheticCdnModes, syntheticModuleId, syntheticPackage } from "./synthetic-cdn-packages";

// Several entry points with `outdir`, `outbase`, and `entryNames`. Each test writes a project
// and its bundle into a temporary directory and imports the output with Node. The request
// ledger is strict: two entry points that import one package cause one request for it.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-entries-");

const depModule = "export const actual = 42; export const token = {};";

function entryOptions(
  entryPoints: BuildOptions["entryPoints"],
  plugin: Options,
  options: BuildOptions = {},
): BuildOptions {
  return featureBuildOptions(plugin, {
    absWorkingDir: project.root,
    entryPoints,
    format: "esm",
    outdir: "out",
    write: true,
    ...options,
  });
}

async function buildEntries(
  entryPoints: BuildOptions["entryPoints"],
  plugin: Options,
  options: BuildOptions = {},
) {
  const result = await build(entryOptions(entryPoints, plugin, options));
  expect(result.warnings).toEqual([]);
  return result;
}

async function importOutput(path: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(project.path(path)).href)) as Record<string, unknown>;
}

describe("two entry points that import one package", () => {
  it.each(syntheticCdnModes)(
    "requests the package once and puts it into both outputs on $name as $mode",
    async ({ cdn, mode }) => {
      await project.write({
        "a.js": 'export { actual, token } from "dep@1.0.0";',
        "b.js": 'export { actual, token } from "dep@1.0.0";',
      });
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", depModule));
      const { metafile } = await buildEntries(["a.js", "b.js"], modeOptions(cdn, mode));

      const moduleId = cdnInput(syntheticModuleId(cdn, mode, "dep@1.0.0"));
      expect(Object.keys(metafile?.outputs ?? {})).toEqual(["out/a.js", "out/b.js"]);
      for (const output of Object.values(metafile?.outputs ?? {})) {
        expect(output.inputs[moduleId]?.bytesInOutput).toBeGreaterThan(0);
      }
      const [a, b] = await Promise.all([importOutput("out/a.js"), importOutput("out/b.js")]);
      expect([a.actual, b.actual]).toEqual([42, 42]);
      // esbuild behaviour: without `splitting`, each output file has its own copy of the code.
      expect(a.token).not.toBe(b.token);
    },
  );
});

describe("outdir, outbase, and entryNames", () => {
  const files = {
    "src/pages/home.js": 'export { actual } from "dep@1.0.0";',
    "src/admin/panel.js": 'export { actual } from "dep@1.0.0";',
  };
  const entries = ["src/pages/home.js", "src/admin/panel.js"];
  const dep = () => publishedPackage(unpkg, "dep@1.0.0", { "index.js": depModule });

  it("keeps the directories of the entry points below their common parent", async () => {
    await project.write(files);
    serve(dep());
    const { metafile } = await buildEntries(entries, unpkg.options);
    expect(Object.keys(metafile?.outputs ?? {}).sort()).toEqual([
      "out/admin/panel.js",
      "out/pages/home.js",
    ]);
    expect((await importOutput("out/pages/home.js")).actual).toBe(42);
  });

  it("keeps the directories below outbase", async () => {
    await project.write(files);
    serve(dep());
    const { metafile } = await buildEntries(entries, unpkg.options, { outbase: "." });
    expect(Object.keys(metafile?.outputs ?? {}).sort()).toEqual([
      "out/src/admin/panel.js",
      "out/src/pages/home.js",
    ]);
    expect((await importOutput("out/src/admin/panel.js")).actual).toBe(42);
  });

  it("names the outputs with entryNames", async () => {
    await project.write(files);
    serve(dep());
    const { metafile } = await buildEntries(entries, unpkg.options, {
      entryNames: "[dir]/[name]-[hash]",
    });
    const outputs = Object.keys(metafile?.outputs ?? {}).sort();
    expect(outputs).toHaveLength(2);
    expect(outputs[0]).toMatch(/^out\/admin\/panel-[A-Z0-9]{8}\.js$/u);
    expect(outputs[1]).toMatch(/^out\/pages\/home-[A-Z0-9]{8}\.js$/u);
    expect((await importOutput(outputs[1] ?? "")).actual).toBe(42);
  });

  it("names the outputs with the keys of an entryPoints object", async () => {
    await project.write(files);
    serve(dep());
    const { metafile } = await buildEntries(
      { "site/home": "src/pages/home.js", "site/panel": "src/admin/panel.js" },
      unpkg.options,
    );
    expect(Object.keys(metafile?.outputs ?? {}).sort()).toEqual([
      "out/site/home.js",
      "out/site/panel.js",
    ]);
  });

  it("applies outExtension to the output of an entry that imports a package", async () => {
    await project.write(files);
    serve(dep());
    const { metafile } = await buildEntries(["src/pages/home.js"], unpkg.options, {
      outExtension: { ".js": ".mjs" },
    });
    expect(Object.keys(metafile?.outputs ?? {})).toEqual(["out/home.mjs"]);
    expect((await importOutput("out/home.mjs")).actual).toBe(42);
  });

  it("writes one output for a JavaScript entry and one for a CSS entry that import one package", async () => {
    await project.write({
      "app.js": 'export { actual } from "dep@1.0.0";',
      "app.css": '@import "dep@1.0.0/style.css";',
    });
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": depModule,
        "style.css": ".fixture { color: red; }",
      }),
    );
    const { metafile } = await buildEntries(["app.js", "app.css"], unpkg.options);
    expect(Object.keys(metafile?.outputs ?? {}).sort()).toEqual(["out/app.css", "out/app.js"]);
    expect(metafile?.outputs["out/app.css"]?.inputs).toHaveProperty(
      cdnInput("https://unpkg.com/dep@1.0.0/style.css"),
    );
  });
});

describe("an entry point that is not a file of the user", () => {
  // An explicit URL is no package request, so the plugin requests no package.json for it.
  const urlEntry = () => publishedFiles(unpkg, "dep@1.0.0", { "index.js": depModule });

  it("bundles an entry point that is an https:// URL", async () => {
    serve(urlEntry());
    const { metafile } = await buildEntries(
      ["https://unpkg.com/dep@1.0.0/index.js"],
      unpkg.options,
    );
    expect(Object.keys(metafile?.outputs ?? {})).toEqual(["out/index.js"]);
    expect(cdnModuleIds({ metafile })).toEqual(["https://unpkg.com/dep@1.0.0/index.js"]);
    expect((await importOutput("out/index.js")).actual).toBe(42);
  });

  it("names the output of a URL entry point with the `out` of an entryPoints entry", async () => {
    serve(urlEntry());
    const { metafile } = await buildEntries(
      [{ in: "https://unpkg.com/dep@1.0.0/index.js", out: "vendor/dep" }],
      unpkg.options,
    );
    expect(Object.keys(metafile?.outputs ?? {})).toEqual(["out/vendor/dep.js"]);
  });

  // Unclear: the plugin leaves every entry point to esbuild, and esbuild looks for a package
  // in node_modules. The README does not say whether an entry point can name a CDN package.
  it("leaves a package name as an entry point to esbuild, which cannot resolve it", async () => {
    const errors = await buildErrors(build(entryOptions(["dep@1.0.0"], unpkg.options)));
    expect(errors).toEqual(['Could not resolve "dep@1.0.0"']);
  });
});

describe("stdin beside entry points", () => {
  it("bundles stdin and a file entry that import one package with one request", async () => {
    await project.write({ "a.js": 'export { actual } from "dep@1.0.0";' });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depModule }));
    const { metafile } = await buildEntries(["a.js"], unpkg.options, {
      stdin: { contents: 'export { actual } from "dep@1.0.0";', sourcefile: "inline.js" },
    });
    expect(Object.keys(metafile?.outputs ?? {}).sort()).toEqual(["out/a.js", "out/stdin.js"]);
    expect((await importOutput("out/stdin.js")).actual).toBe(42);
  });
});
