import type { BuildResult } from "esbuild";
import { describe, expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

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

function readBundleValue(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

// A CDN build names a package that its importer does not declare with no version. esm.sh's
// build of mobx-react-lite@4.1.0 imports "/react-dom?target=es2022", and jsDelivr's build
// imports "/npm/react-dom/+esm": react-dom is an optional peer dependency of that release.
describe("a package URL with no version in a jsDelivr build", () => {
  const npm = "https://cdn.jsdelivr.net/npm";
  const jsdelivr = { cdn: "jsdelivr" } as const;
  const library = `${npm}/library@1.0.0/+esm`;

  it("gets the versions pin of the package", async () => {
    const dependency = `${npm}/dep@1.2.3/+esm`;
    serve([
      cdnBody(library, 'export { actual } from "/npm/dep/+esm";'),
      cdnBody(dependency, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', {
      ...jsdelivr,
      versions: { dep: "1.2.3" },
    });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });

  it("gets the pin for a subpath and for a scoped package", async () => {
    const hooks = `${npm}/dep@1.2.3/hooks/+esm`;
    const scoped = `${npm}/@fixture/dep@4.5.6/+esm`;
    serve([
      cdnBody(
        library,
        'export { actual } from "/npm/dep/hooks/+esm"; import "/npm/@fixture/dep/+esm";',
      ),
      cdnBody(hooks, answer),
      cdnBody(scoped, "globalThis.loaded = true;"),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', {
      ...jsdelivr,
      versions: { dep: "1.2.3", "@fixture/dep": "4.5.6" },
    });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, hooks, scoped]);
  });

  it("shares the version that the app's own import of the package got", async () => {
    const dependency = `${npm}/dep@2.3.4/+esm`;
    serve([
      cdnManifest(`${npm}/dep@%5E2.0.0/package.json`, { name: "dep", version: "2.3.4" }),
      cdnBody(dependency, answer),
      cdnBody(library, 'export { actual as fromLibrary } from "/npm/dep/+esm";'),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "dep@^2.0.0"; export { fromLibrary } from "library@1.0.0";',
      jsdelivr,
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });

  it("asks jsDelivr for the newest version when the build has none", async () => {
    const dependency = `${npm}/dep@3.0.0/+esm`;
    serve([
      cdnBody(library, 'export { actual } from "/npm/dep/+esm";'),
      cdnManifest(`${npm}/dep@*/package.json`, { name: "dep", version: "3.0.0" }),
      cdnBody(dependency, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', jsdelivr);
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });
});

describe("a package URL with no version in an esm.sh build", () => {
  const esm = "https://esm.sh";
  const es2022 = "?target=es2022";
  const library = `${esm}/library@1.0.0${es2022}`;

  it("gets the versions pin of the package", async () => {
    const dependency = `${esm}/dep@1.2.3${es2022}`;
    serve([
      cdnBody(library, `export { actual } from "/dep${es2022}";`),
      cdnBody(dependency, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', {
      cdn: "esm",
      versions: { dep: "1.2.3" },
    });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });

  it("gets the pin for a subpath and for a scoped package", async () => {
    const compat = `${esm}/dep@1.2.3/compat${es2022}`;
    const scoped = `${esm}/@fixture/dep@4.5.6${es2022}`;
    serve([
      cdnBody(
        library,
        `export { actual } from "/dep/compat${es2022}"; import "/@fixture/dep${es2022}";`,
      ),
      cdnBody(compat, answer),
      cdnBody(scoped, "globalThis.loaded = true;"),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', {
      cdn: "esm",
      versions: { dep: "1.2.3", "@fixture/dep": "4.5.6" },
    });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, compat, scoped]);
  });

  it("shares the version that the app's own import of the package got", async () => {
    const dependency = `${esm}/dep@2.3.4${es2022}`;
    serve([
      cdnManifest(`${esm}/dep@latest/package.json`, { name: "dep", version: "2.3.4" }),
      cdnBody(dependency, answer),
      cdnBody(library, `export { actual as fromLibrary } from "/dep${es2022}";`),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "dep"; export { fromLibrary } from "library@1.0.0";',
      { cdn: "esm", packageJson: false },
    );
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });

  it("asks esm.sh for the newest version when the build has none", async () => {
    const dependency = `${esm}/dep@3.0.0${es2022}`;
    serve([
      cdnBody(library, `export { actual } from "/dep${es2022}";`),
      cdnManifest(`${esm}/dep@*/package.json`, { name: "dep", version: "3.0.0" }),
      cdnBody(dependency, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', { cdn: "esm" });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, dependency]);
  });

  it("uses a substitute for a Node builtin as written", async () => {
    const substitute = `${esm}/node/process.mjs`;
    serve([
      cdnBody(library, 'export { actual } from "/node/process.mjs";'),
      cdnBody(substitute, answer),
    ]);
    const result = await buildCdnCase('export { actual } from "library@1.0.0";', { cdn: "esm" });
    expect(readBundleValue(result)).toBe(42);
    expectCdnInputs(result, [library, substitute]);
  });
});
