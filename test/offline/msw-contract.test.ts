import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();

it("uses the actual fetch redirect response with its final URL", async () => {
  const entry = "https://esm.sh/fixture@1.2.3?target=es2022";
  const finalUrl = "https://esm.sh/fixture@1.2.3/es2022/index.mjs?build=one";
  serve([
    { url: entry, response: () => HttpResponse.redirect(finalUrl, 302) },
    cdnBody(finalUrl, "export const actual = 42;"),
  ]);
  const result = await buildCdnCase(`export { actual } from ${JSON.stringify(entry)};`, {});
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("surfaces provider HTTP failures without falling through to a live request", async () => {
  const url = "https://unpkg.com/fixture@1.2.3/failure.js?mode=raw";
  // 503 is retried, so the route is served for each of the three attempts.
  const unavailable = { url, response: () => new HttpResponse(null, { status: 503 }) };
  serve([unavailable, unavailable, unavailable]);
  await expect(buildCdnCase(`import ${JSON.stringify(url)};`, { cdn: "unpkg" })).rejects.toThrow(
    "503",
  );
});

it("does not ask a CDN to resolve an explicitly external runtime scheme", async () => {
  const result = await buildCdnCase(
    'export * from "node:path";',
    { cdn: "unpkg" },
    {
      platform: "node",
      format: "esm",
    },
  );
  const imports = Object.values(result.metafile?.outputs ?? {}).flatMap((output) => output.imports);
  expect(imports).toEqual([{ path: "node:path", kind: "import-statement", external: true }]);
});
