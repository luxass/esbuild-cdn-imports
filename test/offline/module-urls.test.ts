import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

const serve = useCdnHttp();

it("uses the final origin and directory for unversioned relative and root-relative imports", async () => {
  const entry = "https://esm.sh/entry.mjs";
  const finalUrl = "https://unpkg.com/dist/entry.mjs";
  const root = "https://unpkg.com/lib/value.js";
  serve([
    { url: entry, response: () => HttpResponse.redirect(finalUrl, 302) },
    cdnBody(
      finalUrl,
      'import child from "./child.mjs"; import root from "/lib/value.js"; export const actual = child + root;',
    ),
    cdnBody("https://unpkg.com/dist/child.mjs", "export default 20;"),
    cdnBody(root, "export default 22;"),
  ]);
  const result = await buildCdnCase(`export { actual } from ${JSON.stringify(entry)};`, {
    cdn: "jsdelivr",
  });
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it("preserves a query containing slashes and uses the pathname to load JSON", async () => {
  const entry = "https://unpkg.com/fixture/data.json?source=https://example.test/a//b";
  serve([cdnBody(entry, '{"value":42}')]);
  const result = await buildCdnCase(
    `import data from ${JSON.stringify(entry)}; export const actual = data.value;`,
    { cdn: "unpkg" },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});

it.each(["pkg@1.2.3", "@fixture/pkg"])(
  "keeps jsDelivr's implicit raw entry inside %s",
  async (name) => {
    const entry = `https://cdn.jsdelivr.net/npm/${name}`;
    serve([
      cdnBody(entry, 'exports.actual = require("./child.cjs").value;'),
      cdnBody(`${entry}/child.cjs`, "module.exports = { value: 42 };"),
    ]);
    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(entry)};`, {
      cdn: "jsdelivr",
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  },
);

it("probes CommonJS directory indexes on the source origin", async () => {
  const entry = "https://unpkg.com/fixture/entry.cjs";
  const base = "https://unpkg.com/fixture/child";
  serve([
    cdnBody(entry, 'exports.actual = require("./child").value;'),
    ...[".js", ".json", ".node", ".cjs"].map((extension) => ({
      method: "HEAD" as const,
      url: base + extension,
      response: () => new HttpResponse(null, { status: 404 }),
    })),
    { method: "HEAD", url: `${base}/index.js`, response: () => new HttpResponse(null) },
    cdnBody(`${base}/index.js`, "module.exports = { value: 42 };"),
  ]);
  const result = await buildCdnCase(
    `export { actual } from ${JSON.stringify(entry)};`,
    { cdn: "esm" },
    { platform: "node" },
  );
  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
});
