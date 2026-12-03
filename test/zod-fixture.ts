import { runInNewContext } from "node:vm";

import { assert, expect } from "vitest";

import type { CdnRequestOptions } from "../src/index";
import { buildWithCDN } from "./__utils";

/** Runs the existing Zod fixture through an actual configured CDN request. */
export async function assertZodFixture(
  cdnOptions: CdnRequestOptions,
  host: string,
  platform: "browser" | "node",
) {
  const { result } = await buildWithCDN("test/fixtures/zod", {
    cdn: cdnOptions.cdn,
    cdnOptions,
    fileName: "zod.ts",
    versions: { zod: "3.24.2" },
    esbuildOptions: { format: "iife", globalName: "fixture", platform, metafile: true },
  });
  const cdnInput = Object.keys(result.metafile?.inputs ?? {}).find((input) =>
    input.startsWith(`cdn-imports:${host}/zod@3.24.2?`),
  );
  assert(cdnInput, `Expected a configured Zod request on ${host}`);
  const globals: { fixture?: { validateUser: (input: unknown) => unknown } } = {};
  runInNewContext(result.outputFiles?.[0]?.text ?? "", globals, { timeout: 1_000 });
  assert(globals.fixture);
  expect(globals.fixture.validateUser({ name: "Ada", age: 30 })).toEqual({ name: "Ada", age: 30 });
  expect(() => globals.fixture?.validateUser({ name: "Ada", age: "30" })).toThrow();
}
