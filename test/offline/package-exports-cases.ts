import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import type { useCdnHttp } from "./cdn-http";
import { cdnBody, cdnManifest } from "./cdn-http";
import { npmPackageCases } from "./npm-package-cases";

interface ProviderFixture {
  base: string;
  options: Options;
  /** The query that marks a published file on this provider; esm.sh needs `?raw=true`. */
  publishedFileQuery?: string;
  /**
   * Set when the provider builds the import cases itself. For those the plugin requests the
   * provider's package URL and leaves the entry choice to the provider. The require cases
   * always load published files: no provider has a build for require().
   */
  providerBuilds?: {
    suffix: string;
    pinsExactVersion: boolean;
    /** The query that the build URL gets in a browser build, which the import cases use. */
    browserPlatformQuery?: string;
  };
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
      const value = `${marker}:${kind}`;
      const { providerBuilds } = fixture;
      const providerSelectsEntry = providerBuilds !== undefined && kind === "import";
      const body =
        kind === "require"
          ? `module.exports = { value: ${JSON.stringify(value)} };`
          : `export const value = ${JSON.stringify(value)};`;
      // jsDelivr needs the manifest only to turn a tag into an exact version.
      const pinsFromManifest =
        providerSelectsEntry && providerBuilds.pinsExactVersion && !/^\d+\.\d+\.\d+/u.test(version);
      const manifest = cdnManifest(`${root}/package.json`, {
        name,
        ...(pinsFromManifest ? { version: "4.5.6" } : {}),
        exports: {
          [subpath ? `.${subpath}` : "."]: {
            import: "./dist/module.mjs",
            require: "./dist/node.cjs",
          },
        },
      });
      let url: string;
      if (providerSelectsEntry) {
        const builtRoot = pinsFromManifest ? `${fixture.base}/${name}@4.5.6` : root;
        const query = providerBuilds.browserPlatformQuery ?? "";
        url = `${builtRoot}${subpath}${providerBuilds.suffix}${query}`;
        serve([...(pinsFromManifest ? [manifest] : []), cdnBody(url, body)]);
      } else {
        url = `${root}/${entry}${fixture.publishedFileQuery ?? ""}`;
        serve([manifest, cdnBody(url, body)]);
      }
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
