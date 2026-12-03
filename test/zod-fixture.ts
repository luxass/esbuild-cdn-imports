import { runInNewContext } from "node:vm";

import type { BuildOptions } from "esbuild";
import { assert, expect } from "vitest";

import type { Options } from "../src/index";
import { buildWithCDN } from "./__utils";

/** Runs the existing Zod fixture through an actual configured CDN request; `inputPrefix` is the start of Zod's module URL. */
export async function assertZodFixture(
  pluginOptions: Pick<Options, "mode" | "build"> & { cdn: NonNullable<Options["cdn"]> },
  inputPrefix: string,
  platform: "browser" | "node",
  esbuildOptions: Pick<BuildOptions, "conditions"> = {},
) {
  const { result } = await buildWithCDN("test/fixtures/zod", {
    ...pluginOptions,
    fileName: "zod.ts",
    versions: { zod: "3.24.2" },
    esbuildOptions: {
      format: "iife",
      globalName: "fixture",
      platform,
      metafile: true,
      ...esbuildOptions,
    },
  });
  const cdnInput = Object.keys(result.metafile?.inputs ?? {}).find((input) =>
    input.startsWith(`cdn-imports:${inputPrefix}`),
  );
  assert(cdnInput, `Expected a configured Zod request that starts with ${inputPrefix}`);
  const globals: { fixture?: { validateUser: (input: unknown) => unknown } } = {};
  runInNewContext(result.outputFiles?.[0]?.text ?? "", globals, { timeout: 1_000 });
  assert(globals.fixture);
  expect(globals.fixture.validateUser({ name: "Ada", age: 30 })).toEqual({ name: "Ada", age: 30 });
  expect(() => globals.fixture?.validateUser({ name: "Ada", age: "30" })).toThrow();
}
