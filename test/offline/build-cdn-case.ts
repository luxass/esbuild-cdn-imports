import { runInNewContext } from "node:vm";

import type { BuildOptions } from "esbuild";
import { build } from "esbuild";
import { expect } from "vitest";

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
