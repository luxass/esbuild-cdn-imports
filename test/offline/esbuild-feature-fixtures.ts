import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileFunction } from "node:vm";

import type { BuildOptions, BuildResult, Metafile, OutputFile } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { afterEach, beforeEach, expect } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { cdnBody, cdnManifest } from "./cdn-http";
import type { SyntheticCdn, SyntheticPackageMode } from "./synthetic-cdn-packages";
import { syntheticCdns } from "./synthetic-cdn-packages";

type Route = ReturnType<typeof cdnBody>;

export const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];

/** Each CDN with published files: the mode in which esbuild itself reads every file of a package. */
export const publishedCdns = syntheticCdns.map((cdn) => ({ name: cdn.label, cdn }));

/** The plugin options that request every package of a CDN in one mode. */
export function modeOptions(cdn: SyntheticCdn, mode: SyntheticPackageMode): Options {
  return { ...cdn.options, mode };
}

/** Serves bytes with exactly this content type, or with no content-type header at all. */
export function cdnBytes(url: string, bytes: Uint8Array, contentType?: string): Route {
  const headers = contentType === undefined ? undefined : { "content-type": contentType };
  return { url, response: () => new HttpResponse(bytes, { headers }) };
}

/** Answers 404, as a CDN does for a file that a package does not contain. */
export function cdnMissing(url: string): Route {
  return { url, response: () => new HttpResponse(null, { status: 404 }) };
}

function splitPackageId(id: string): { name: string; version: string } {
  const versionStart = id.lastIndexOf("@");
  return { name: id.slice(0, versionStart), version: id.slice(versionStart + 1) };
}

/** The manifest route of the exact version `id`, which is `name@version`. */
export function publishedManifest(
  cdn: SyntheticCdn,
  id: string,
  fields: Record<string, unknown> = { main: "./index.js" },
): Route {
  return cdnManifest(`${cdn.base}/${id}/package.json`, { ...splitPackageId(id), ...fields });
}

/** The routes of published files of `id`, without the manifest. A string is text; bytes are served with no content type. */
export function publishedFiles(
  cdn: SyntheticCdn,
  id: string,
  files: Record<string, string | Uint8Array>,
): Route[] {
  return Object.entries(files).map(([path, body]) => {
    const url = cdn.fileUrl(`${id}/${path}`);
    return typeof body === "string" ? cdnBody(url, body) : cdnBytes(url, body);
  });
}

/**
 * The routes of a package that is requested as published files by its exact version: one
 * manifest and one route for each file. `id` is `name@version`. The manifest has
 * `main: "./index.js"` unless `fields` replaces it.
 */
export function publishedPackage(
  cdn: SyntheticCdn,
  id: string,
  files: Record<string, string | Uint8Array>,
  fields?: Record<string, unknown>,
): Route[] {
  return [publishedManifest(cdn, id, fields), ...publishedFiles(cdn, id, files)];
}

/** The module ID that esbuild's metafile has for a CDN URL. */
export function cdnInput(url: string): string {
  return `cdn-imports:${url}`;
}

/** The metafile keys of the CDN modules of a build, sorted, without the namespace. */
export function cdnInputUrls(result: { metafile?: Metafile }): string[] {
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
