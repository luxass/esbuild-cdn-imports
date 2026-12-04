import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import type { BuildOptions, Metafile } from "esbuild";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import {
  buildErrors,
  cdnInput,
  featureBuildOptions,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import { modeOptions, publishedPackage, unpkg } from "./synthetic-cdn-packages";
import { syntheticCdnModes, syntheticModuleId, syntheticPackage } from "./synthetic-cdn-packages";

// Code splitting: `splitting: true` with `format: "esm"` and `outdir`. Each test writes a
// project and its bundle into a temporary directory and imports the entry files with Node, so
// that the chunks load each other as they do in a browser. The request ledger is strict: a
// module that two entry points share must be requested exactly once.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-splitting-");

// A module with state: two copies of it give two tokens.
const tokenModule = "export const token = { id: 'dep' };";

function splittingOptions(
  entryPoints: string[],
  plugin: Options,
  options: BuildOptions = {},
): BuildOptions {
  return featureBuildOptions(plugin, {
    absWorkingDir: project.root,
    entryPoints,
    format: "esm",
    splitting: true,
    outdir: "out",
    write: true,
    ...options,
  });
}

async function buildSplit(entryPoints: string[], plugin: Options, options: BuildOptions = {}) {
  const result = await build(splittingOptions(entryPoints, plugin, options));
  expect(result.warnings).toEqual([]);
  return result as typeof result & { metafile: Metafile };
}

/** Imports a file of the written bundle with Node. */
async function importOutput(path: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(project.path("out", path)).href)) as Record<string, unknown>;
}

/** The output files of the metafile that contain bytes of the CDN module `url`. */
function outputsWith(metafile: Metafile, url: string): string[] {
  return Object.entries(metafile.outputs)
    .filter(([, output]) => (output.inputs[cdnInput(url)]?.bytesInOutput ?? 0) > 0)
    .map(([path]) => path);
}

describe("a package that two entry points share", () => {
  it.each(syntheticCdnModes)(
    "lands in one chunk and is requested once on $name as $mode",
    async ({ cdn, mode }) => {
      await project.write({
        "a.js": 'export { token } from "dep@1.0.0";',
        "b.js": 'export { token } from "dep@1.0.0";',
      });
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", tokenModule));
      const { metafile } = await buildSplit(["a.js", "b.js"], modeOptions(cdn, mode));

      const moduleId = syntheticModuleId(cdn, mode, "dep@1.0.0");
      const [chunk, ...others] = outputsWith(metafile, moduleId);
      expect(others).toEqual([]);
      expect(chunk).toMatch(/^out\/chunk-[A-Z0-9]{8}\.js$/u);

      const [a, b] = await Promise.all([importOutput("a.js"), importOutput("b.js")]);
      expect(a.token).toEqual({ id: "dep" });
      expect(a.token).toBe(b.token);
    },
  );

  it("puts the chunk where chunkNames says", async () => {
    await project.write({
      "a.js": 'export { token } from "dep@1.0.0";',
      "b.js": 'export { token } from "dep@1.0.0";',
    });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }));
    const { metafile } = await buildSplit(["a.js", "b.js"], unpkg.options, {
      chunkNames: "shared/[name].[hash]",
    });
    const chunks = outputsWith(metafile, "https://unpkg.com/dep@1.0.0/index.js");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatch(/^out\/shared\/chunk\.[A-Z0-9]{8}\.js$/u);
    expect(await readdir(project.path("out", "shared"))).toHaveLength(1);
    const [a, b] = await Promise.all([importOutput("a.js"), importOutput("b.js")]);
    expect(a.token).toBe(b.token);
  });

  it("shares one chunk between an entry point and a package that both import a dependency", async () => {
    await project.write({
      "a.js": 'export { token } from "dep@1.0.0";',
      "b.js": 'export { token } from "lib@1.0.0";',
    });
    serve([
      ...publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }),
      ...publishedPackage(
        unpkg,
        "lib@1.0.0",
        { "index.js": 'export { token } from "dep";' },
        { main: "./index.js", dependencies: { dep: "1.0.0" } },
      ),
    ]);
    const { metafile } = await buildSplit(["a.js", "b.js"], unpkg.options);
    expect(outputsWith(metafile, "https://unpkg.com/dep@1.0.0/index.js")).toHaveLength(1);
    const [a, b] = await Promise.all([importOutput("a.js"), importOutput("b.js")]);
    expect(a.token).toBe(b.token);
  });
});

describe("a dynamic import() of a package", () => {
  it.each(syntheticCdnModes)(
    "becomes a chunk that the entry loads when it runs, on $name as $mode",
    async ({ cdn, mode }) => {
      await project.write({ "a.js": 'export const load = () => import("dep@1.0.0");' });
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", tokenModule));
      const { metafile } = await buildSplit(["a.js"], modeOptions(cdn, mode));

      const chunks = outputsWith(metafile, syntheticModuleId(cdn, mode, "dep@1.0.0"));
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).not.toBe("out/a.js");
      // The name of a chunk file is a plain file name: it has no query of the module ID.
      // esbuild names it after the last part of the URL, such as "dep@1.0" or "+esm".
      expect(chunks[0]).toMatch(/^out\/[\w@.+-]+-[A-Z0-9]{8}\.js$/u);

      const entry = await importOutput("a.js");
      const loaded = await (entry.load as () => Promise<Record<string, unknown>>)();
      expect(loaded.token).toEqual({ id: "dep" });
    },
  );

  it("names the chunk after the file of the package with chunkNames [name]", async () => {
    await project.write({ "a.js": 'export const load = () => import("dep@1.0.0/lazy.js");' });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "lazy.js": "export const lazy = 42;" }));
    const { metafile } = await buildSplit(["a.js"], unpkg.options, {
      chunkNames: "chunks/[name]-[hash]",
    });
    const chunks = outputsWith(metafile, "https://unpkg.com/dep@1.0.0/lazy.js");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatch(/^out\/chunks\/lazy-[A-Z0-9]{8}\.js$/u);
    const entry = await importOutput("a.js");
    const loaded = await (entry.load as () => Promise<Record<string, unknown>>)();
    expect(loaded.lazy).toBe(42);
  });

  it("gives the static and the dynamic import of one package the same instance, with one request", async () => {
    await project.write({
      "a.js": 'export { token } from "dep@1.0.0"; export const load = () => import("dep@1.0.0");',
    });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }));
    await buildSplit(["a.js"], unpkg.options);
    const entry = await importOutput("a.js");
    const loaded = await (entry.load as () => Promise<Record<string, unknown>>)();
    expect(loaded.token).toBe(entry.token);
  });

  it("requests a dependency of two lazy packages once and loads it as one chunk", async () => {
    await project.write({
      "a.js": `export const first = () => import("first@1.0.0");
               export const second = () => import("second@1.0.0");`,
    });
    const library = (id: string) =>
      publishedPackage(
        unpkg,
        id,
        { "index.js": 'export { token } from "dep";' },
        { main: "./index.js", dependencies: { dep: "1.0.0" } },
      );
    serve([
      ...library("first@1.0.0"),
      ...library("second@1.0.0"),
      ...publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }),
    ]);
    const { metafile } = await buildSplit(["a.js"], unpkg.options);
    expect(outputsWith(metafile, "https://unpkg.com/dep@1.0.0/index.js")).toHaveLength(1);
    const entry = await importOutput("a.js");
    const [first, second] = await Promise.all([
      (entry.first as () => Promise<Record<string, unknown>>)(),
      (entry.second as () => Promise<Record<string, unknown>>)(),
    ]);
    expect(first.token).toBe(second.token);
  });

  it("keeps a dynamic import in the entry chunk without splitting", async () => {
    await project.write({ "a.js": 'export const load = () => import("dep@1.0.0");' });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }));
    const { metafile } = await buildSplit(["a.js"], unpkg.options, { splitting: false });
    expect(Object.keys(metafile.outputs)).toEqual(["out/a.js"]);
    const entry = await importOutput("a.js");
    const loaded = await (entry.load as () => Promise<Record<string, unknown>>)();
    expect(loaded.token).toEqual({ id: "dep" });
  });
});

describe("a dynamic import that esbuild cannot analyse", () => {
  // esbuild behaviour: esbuild asks a plugin only about an import whose specifier is a string
  // literal. It leaves these expressions as written, and the plugin makes no request.
  it.each([
    ["a template literal with a package name", "import(`dep/locale/${name}.js`)"],
    ["a variable", "import(name)"],
    ["a string concatenation", 'import("dep/locale/" + name + ".js")'],
  ])("leaves %s as esbuild leaves it", async (_name, expression) => {
    await project.write({ "a.js": `export const load = (name) => ${expression};` });
    const { metafile, outputFiles } = await buildSplit(["a.js"], unpkg.options, { write: false });
    expect(outputFiles?.[0]?.text).toContain(expression);
    expect(Object.keys(metafile.inputs)).toEqual(["a.js"]);
  });

  // esbuild behaviour: for a file on disk, esbuild turns "./locale/" + name into a table of
  // the files on disk that match. A CDN module has no directory on disk, and esbuild asks no
  // plugin about such a pattern, so it reports an error that the plugin cannot prevent.
  it.each([
    {
      name: "import() of a relative template literal",
      body: "export const load = (name) => import(`./locale/${name}.js`);",
      error: 'Could not resolve import("./locale/**/*.js")',
    },
    {
      name: "require() of a relative string concatenation",
      body: 'exports.load = (name) => require("./locale/" + name);',
      error: 'Could not resolve require("./locale/**/*")',
    },
    {
      // For a file on disk, a pattern inside try/catch that matches no file is a warning.
      name: "require() of a relative string concatenation inside try/catch",
      body: 'exports.load = (name) => { try { return require("./locale/" + name); } catch { return null; } };',
      error: 'Could not resolve require("./locale/**/*")',
    },
  ])("fails the build for $name inside a CDN module", async ({ body, error }) => {
    await project.write({ "a.js": 'export { load } from "dep@1.0.0";' });
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": body }));
    const errors = await buildErrors(build(splittingOptions(["a.js"], unpkg.options)));
    expect(errors).toEqual([error]);
  });
});

describe("splitting with another output format", () => {
  it('fails with esbuild\'s own error for format: "iife"', async () => {
    await project.write({ "a.js": 'export { token } from "dep@1.0.0";' });
    const errors = await buildErrors(
      build(splittingOptions(["a.js"], unpkg.options, { format: "iife" })),
    );
    expect(errors).toEqual(['Splitting currently only works with the "esm" format']);
  });
});
