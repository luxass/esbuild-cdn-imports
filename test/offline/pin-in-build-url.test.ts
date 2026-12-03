import type { BuildResult } from "esbuild";
import { describe, expect, it } from "vitest";

import { buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once,
// and a request for anything else fails the test.
const serve = useCdnHttp();

const answer = "export const actual = 42;";

function expectCdnInputs(result: BuildResult, urls: string[]) {
  const inputs = Object.keys(result.metafile?.inputs ?? {}).filter((input) =>
    input.startsWith("cdn-imports:"),
  );
  expect(inputs.sort()).toEqual(urls.map((url) => `cdn-imports:${url}`).sort());
}

// A `versions` pin is the first rule for the version of a request. A version that the build
// already has is the third. A CDN build can bring a second version of a pinned package by the
// path of a build file, as esm.sh's build of `react-dom` does for React. A later package URL
// for the pinned package must still get the pin.
describe("a versions pin for a package URL in a CDN build", () => {
  const esm = "https://esm.sh";
  const es2022 = "?target=es2022";
  const renderer = `${esm}/renderer@1.0.0${es2022}`;
  const newerBuildFile = `${esm}/dep@1.5.0/es2022/dep.mjs`;
  const library = `${esm}/library@1.0.0${es2022}`;
  const pinned = `${esm}/dep@1.2.0${es2022}`;

  it.each([
    { written: "a range", url: `/dep@^1.0.0${es2022}` },
    { written: "another exact version", url: `/dep@1.0.0${es2022}` },
    { written: "the pin itself", url: `/dep@1.2.0${es2022}` },
  ])(
    "wins over a newer version that a build file path brought, when the URL names $written",
    async ({ url }) => {
      serve([
        // The build file is resolved when this module is read, before the library is loaded.
        cdnBody(
          renderer,
          `import "/dep@1.5.0/es2022/dep.mjs"; export { actual } from "/library@1.0.0${es2022}";`,
        ),
        cdnBody(newerBuildFile, "globalThis.newer = true;"),
        cdnBody(library, `export { actual } from "${url}";`),
        cdnBody(pinned, answer),
      ]);
      const result = await buildCdnCaseWithWarnings('export { actual } from "renderer@1.0.0";', {
        cdn: "esm",
        versions: { dep: "1.2.0" },
      });
      expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
      expectCdnInputs(result, [renderer, newerBuildFile, library, pinned]);
    },
  );
});
