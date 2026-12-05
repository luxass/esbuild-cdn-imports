import { describe, expect, it } from "vitest";

import { SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE } from "../../src/core/load/shared-package-commonjs-view";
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
   * build for Node, where the `auto` mode selects published files.
   */
  providerBuilds?: {
    suffix: string;
    /** The query that the build URL gets in a browser build, which the import cases use. */
    browserPlatformQuery?: string;
    /**
     * Set when the mode asks for a build in a Node build too. An import then gets the build.
     * The require cases are in the user's file, so the package is shared, and the require()
     * gets a CommonJS view of that build.
     */
    requireGetsViewOfBuild?: boolean;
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
      // Every request gets its exact version first: a tag is read from the manifest, which the
      // CDN serves at the tag's own path, and every module ID names that exact version.
      const floating = !/^\d+\.\d+\.\d+/u.test(version);
      const exactVersion = floating ? "4.5.6" : version;
      const root = `${fixture.base}/${name}@${exactVersion}`;
      const entry = kind === "require" ? "dist/node.cjs" : "dist/module.mjs";
      const value = `${marker}:${kind}`;
      const { providerBuilds } = fixture;
      const requireGetsViewOfBuild =
        kind === "require" && providerBuilds?.requireGetsViewOfBuild === true;
      const providerSelectsEntry =
        providerBuilds !== undefined && (kind === "import" || requireGetsViewOfBuild);
      let body: string;
      if (requireGetsViewOfBuild) {
        // A CDN's build of a CommonJS file exports `module.exports` as its default.
        body = `var exported = { value: ${JSON.stringify(value)} }; export default exported;`;
      } else if (kind === "require") {
        body = `module.exports = { value: ${JSON.stringify(value)} };`;
      } else {
        body = `export const value = ${JSON.stringify(value)};`;
      }
      const manifest = cdnManifest(`${fixture.base}/${name}@${version}/package.json`, {
        name,
        version: exactVersion,
        exports: {
          [subpath ? `.${subpath}` : "."]: {
            import: "./dist/module.mjs",
            require: "./dist/node.cjs",
          },
        },
      });
      let url: string;
      if (providerSelectsEntry) {
        const query = kind === "import" ? (providerBuilds.browserPlatformQuery ?? "") : "";
        url = `${root}${subpath}${providerBuilds.suffix}${query}`;
        // A build needs the manifest only to turn a tag into an exact version.
        serve([...(floating ? [manifest] : []), cdnBody(url, body)]);
      } else {
        // The manifest that answers a tag is kept for the exact version too: one request.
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
      const inputs = Object.keys(bundle.metafile?.inputs ?? {});
      expect(inputs.some((input) => input.startsWith(`cdn-imports:${url}`))).toBe(true);
      expect(inputs.includes(`${SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE}:${url}`)).toBe(
        requireGetsViewOfBuild,
      );
    });
  });
}
