import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();

it("resolves an excluded package from an installed fixture without a CDN request", async () => {
  const source = 'import { z } from "zod"; export const actual = z.number().safeParse(42).success;';
  const result = await buildCdnCase(
    source,
    { exclude: ["zod"], cdn: "esm", build: { external: true } },
    {
      stdin: {
        contents: source,
        resolveDir: fileURLToPath(new URL("../fixtures/zod", import.meta.url)),
      },
    },
  );
  const inputs = Object.keys(result.metafile?.inputs ?? {});
  expect(inputs.some((input) => input.includes("node_modules") && input.includes("zod@"))).toBe(
    true,
  );
  expect(inputs.every((input) => !input.startsWith("cdn-imports:"))).toBe(true);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(true);
});

it("does not add the configured provider's query options to an explicit URL", async () => {
  const url = "https://cdn.jsdelivr.net/npm/fixture@1.2.3/+esm";
  serve([cdnBody(url, "export const actual = 42;")]);
  const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {
    cdn: "unpkg",
    mode: "cdn-build",
    build: { target: "node" },
  });
  expect(Object.keys(result.metafile?.inputs ?? {})).toContain(`cdn-imports:${url}`);
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});
