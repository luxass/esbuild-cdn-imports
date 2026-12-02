import { runInNewContext } from "node:vm";

import { assert, expect } from "vitest";

import type { Options } from "../src/index";
import { buildWithCDN } from "./__utils";

/** Builds the existing Vue fixture against the real provider and exercises its reactive output. */
export async function assertVueFixture(
  cdn: NonNullable<Options["cdn"]>,
  providerPrefix: string,
  platform: "browser" | "node",
  useJsdelivrEsm?: boolean,
) {
  const { result } = await buildWithCDN("test/fixtures/vue", {
    cdn,
    useJsdelivrEsm,
    fileName: "vue.ts",
    versions: { vue: "3.5.13" },
    esbuildOptions: { format: "iife", globalName: "fixture", platform, metafile: true },
  });
  const inputNames = Object.keys(result.metafile?.inputs ?? {});
  expect(
    inputNames.some((input) => input.startsWith(`cdn-imports:${providerPrefix}/vue@3.5.13`)),
  ).toBe(true);
  expect(inputNames.some((input) => input.includes("node_modules/"))).toBe(false);
  const globals: {
    fixture?: { increment: () => number };
    process?: { env: { NODE_ENV: string } };
  } = {};
  if (platform === "node") globals.process = { env: { NODE_ENV: "production" } };
  runInNewContext(result.outputFiles?.[0]?.text ?? "", globals, { timeout: 1_000 });
  assert(globals.fixture);
  expect(globals.fixture.increment()).toBe(2);
  expect(globals.fixture.increment()).toBe(4);
}
