import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import type { useCdnHttp } from "./cdn-http";
import { cdnBody, cdnManifest } from "./cdn-http";
import { npmPackageCases } from "./npm-package-cases";

interface ProviderFixture {
  base: string;
  options: Options;
  transformedImports?: boolean;
}

/** Runs the same import/require export graph against one provider's exact request paths. */
export function describePackageExports(
  label: string,
  fixture: ProviderFixture,
  serve: ReturnType<typeof useCdnHttp>,
) {
  describe(label, () => {
    it.each(npmPackageCases())("resolves $kind $specifier", async (testCase) => {
      const { name, version, kind, subpath, marker, specifier } = testCase;
      const root = `${fixture.base}/${name}@${version}`;
      const entry = kind === "require" ? "dist/node.cjs" : "dist/module.mjs";
      const url = `${root}/${entry}`;
      const value = `${marker}:${kind}`;
      const transformed = kind === "import" && fixture.transformedImports === true;
      const requestUrl = transformed ? `${url}/+esm` : url;
      serve([
        cdnManifest(`${root}/package.json`, {
          name,
          exports: {
            [subpath ? `.${subpath}` : "."]: {
              import: "./dist/module.mjs",
              require: "./dist/node.cjs",
            },
          },
        }),
        cdnBody(
          requestUrl,
          kind === "require"
            ? `module.exports = { value: ${JSON.stringify(value)} };`
            : `export const value = ${JSON.stringify(value)};`,
        ),
      ]);
      const source =
        kind === "require"
          ? `export const actual = require(${JSON.stringify(specifier)}).value;`
          : `export { value as actual } from ${JSON.stringify(specifier)};`;
      const bundle = await buildCdnCase(source, fixture.options, {
        platform: kind === "require" ? "node" : "browser",
      });
      expect(readCdnCaseValue(bundle.outputFiles?.[0]?.text ?? "")).toBe(value);
      expect(
        Object.keys(bundle.metafile?.inputs ?? {}).some((input) =>
          input.startsWith(`cdn-imports:${url}`),
        ),
      ).toBe(true);
    });
  });
}
