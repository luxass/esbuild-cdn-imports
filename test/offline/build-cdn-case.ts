import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileFunction, runInNewContext } from "node:vm";

import type {
  BuildFailure,
  BuildOptions,
  BuildResult,
  Message,
  Metafile,
  OutputFile,
} from "esbuild";
import { build } from "esbuild";
import { afterEach, beforeEach, expect } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";

/** Bundles like `buildCdnCase`, but returns the build's warnings for the test to assert. */
export function buildCdnCaseWithWarnings(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
) {
  return build({
    stdin: { contents: source },
    bundle: true,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(plugin)],
    ...options,
  });
}

/** Bundles a synthetic package graph with the real esbuild plugin and exposes its input paths. */
export async function buildCdnCase(source: string, plugin: Options, options: BuildOptions = {}) {
  const result = await buildCdnCaseWithWarnings(source, plugin, options);
  expect(result.warnings).toEqual([]);
  return result;
}

/** Executes a deterministic test bundle without adding any Node globals to its context. */
export function readCdnCaseValue(output: string): unknown {
  const globals: { result?: { actual: unknown } } = {};
  runInNewContext(output, globals, { timeout: 1_000 });
  return globals.result?.actual;
}

/** The module ID that esbuild's metafile has for a CDN URL. */
export function cdnInput(url: string): string {
  return `cdn-imports:${url}`;
}

/** The module IDs of the CDN modules of a build, sorted: the metafile keys without the namespace. */
export function cdnModuleIds(result: { metafile?: Metafile }): string[] {
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith("cdn-imports:"))
    .map((input) => input.slice("cdn-imports:".length))
    .sort();
}

/** The one output file whose path ends with `suffix`; throws when there is none or more than one. */
export function outputFile(result: { outputFiles?: OutputFile[] }, suffix: string): OutputFile {
  const files = (result.outputFiles ?? []).filter((file) => file.path.endsWith(suffix));
  const [file] = files;
  if (!file || files.length !== 1) {
    const paths = (result.outputFiles ?? []).map((output) => output.path).join(", ");
    throw new Error(`Expected one output file that ends with ${suffix}; the build has: ${paths}`);
  }
  return file;
}

/** The text of the one output file whose path ends with `suffix`. */
export function outputText(result: { outputFiles?: OutputFile[] }, suffix: string): string {
  return outputFile(result, suffix).text;
}

/** The imports that every output file of the build keeps, as the metafile lists them. */
export function outputImports(result: { metafile?: Metafile }) {
  return Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports);
}

/** The base options of a feature test: a bundle in memory with the plugin, and no log output. */
export function featureBuildOptions(plugin: Options, options: BuildOptions = {}): BuildOptions {
  return {
    bundle: true,
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins: [CDNImports(plugin)],
    ...options,
  };
}

type FeatureBuildResult = BuildResult<{ write: false; metafile: true }>;

/** Bundles source from `stdin` with the plugin and returns the build with its warnings; it sets no format and no global name. */
export function buildFeatureWithWarnings(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<FeatureBuildResult> {
  return build({
    stdin: { contents: source },
    ...featureBuildOptions(plugin, options),
  }) as Promise<FeatureBuildResult>;
}

/** Bundles like `buildFeatureWithWarnings`, and fails the test when the build has a warning. */
export async function buildFeature(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<FeatureBuildResult> {
  const result = await buildFeatureWithWarnings(source, plugin, options);
  expect(result.warnings.map(({ text }) => text)).toEqual([]);
  return result;
}

/** Bundles a stylesheet from `stdin` into `out/stdin.css`. */
export function buildStylesheet(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<FeatureBuildResult> {
  return buildFeature(source, plugin, {
    stdin: { contents: source, loader: "css" },
    outdir: "out",
    ...options,
  });
}

/** Runs CommonJS output and returns its `module.exports`; `require` serves the externals of the bundle. */
export function evaluateCommonJs(
  text: string,
  require: (specifier: string) => unknown = () => {
    throw new Error("The bundle must not call require()");
  },
): Record<string, unknown> {
  const module = { exports: {} as Record<string, unknown> };
  // The text is the bundle of a synthetic package. It runs as the body of a CommonJS wrapper.
  const wrapper = compileFunction(text, ["module", "exports", "require"]);
  wrapper(module, module.exports, require);
  return module.exports;
}

/** Imports ES module output that has no relative import, from a `data:` URL. */
export async function importEsmText(text: string): Promise<Record<string, unknown>> {
  const url = `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
  return (await import(url)) as Record<string, unknown>;
}

/** The messages of a failed esbuild build, or an empty list when the build passed. */
export async function buildErrors(building: Promise<unknown>): Promise<string[]> {
  try {
    await building;
    return [];
  } catch (error) {
    const { errors } = error as { errors?: Array<{ text: string }> };
    if (!errors) throw error;
    return errors.map(({ text }) => text);
  }
}

/**
 * A temporary directory for each test of a file: a project with real files, or the place where
 * a bundle is written so that Node can run it. The path is the real path, because esbuild names
 * an importer by it.
 */
export function useTemporaryDirectory(prefix: string) {
  let root = "";

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  return {
    /** The directory of the running test. */
    get root(): string {
      return root;
    },
    /** The absolute path of a file in the directory. */
    path: (...segments: string[]): string => join(root, ...segments),
    /** Writes files into the directory; an object is written as JSON. */
    async write(files: Record<string, string | Uint8Array | object>): Promise<void> {
      for (const [path, contents] of Object.entries(files)) {
        const file = join(root, path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(
          file,
          typeof contents === "string" || contents instanceof Uint8Array
            ? contents
            : JSON.stringify(contents),
        );
      }
    },
  };
}

/** Waits for a build that must fail, and returns its errors; rejects when the build passes. */
export async function readBuildErrors(build: Promise<unknown>): Promise<Message[]> {
  const failure = await build.then(
    () => {
      throw new Error("The build did not fail.");
    },
    (error: unknown) => error as BuildFailure,
  );
  // An error that is not a build failure of esbuild is a fault of the test.
  if (!Array.isArray(failure.errors)) throw failure;
  return failure.errors;
}

/** Waits for a build that must fail, and returns the text of each error. */
export async function readBuildErrorTexts(build: Promise<unknown>): Promise<string[]> {
  return (await readBuildErrors(build)).map((error) => error.text);
}

/** Runs the bundle of a build and returns its `actual` export. */
export function readBuildValue(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

/** The text of each warning of a build. */
export function readWarningTexts(result: { warnings: { text: string }[] }): string[] {
  return result.warnings.map(({ text }) => text);
}

/** The text of each error of a failed build. */
export function readErrorTexts(failure: { errors: { text: string }[] }): string[] {
  return failure.errors.map(({ text }) => text);
}

/** Bundles like `buildCdnCaseWithWarnings`, and returns esbuild's failure; throws when the build passes. */
export async function buildCdnCaseFailure(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(source, plugin, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

/** Asserts the CDN modules of a build, in any order. */
export function expectCdnModuleIds(result: { metafile?: Metafile }, urls: string[]): void {
  expect(cdnModuleIds(result)).toEqual([...urls].sort());
}

export const runnable: BuildOptions = { format: "iife", globalName: "result" };
