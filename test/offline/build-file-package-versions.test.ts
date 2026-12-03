import type { BuildFailure } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import type { SyntheticCdn } from "./synthetic-cdn-packages";
import {
  cdnModuleIds,
  syntheticCdns,
  syntheticLibrary,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// A CDN build can name a file of another package by path, as esm.sh's build of `react-dom`
// names `/react@19.1.0/es2022/react.mjs`. The plugin uses such a path as written: it is no
// package request, so it gets no version rule and no plan. The version is in the bundle all
// the same. The plugin records it, so that the build reports a second version of a shared
// package, and so that a later request can share it.
const serve = useCdnHttp();

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];

async function buildFailureOf(source: string, options: Options): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(source, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function warningsOf(result: { warnings: { text: string }[] }): string[] {
  return result.warnings.map(({ text }) => text);
}

const dependencyBody = (version: string) => `export const version = ${JSON.stringify(version)};`;
const libraryBody = (dependencySpecifier: string) =>
  `export { version as libraryVersion } from ${JSON.stringify(dependencySpecifier)};`;
const appSource = `
  import { version } from "dep@1.4.0";
  import { libraryVersion } from "lib@1.0.0";
  export const actual = [version, libraryVersion];
`;
const twoVersionsText =
  'Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports, and dep@1.2.0, which lib@1.0.0 imports. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "1.2.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.';

// The path by which a build of each CDN can name a file of another package, and the URL that
// the path means. esm.sh names a build file. The other two name a published file.
const filePaths = [
  {
    cdn: esmSh,
    specifier: (id: string) => `/${id}/es2022/dep.mjs`,
    url: (id: string) => `https://esm.sh/${id}/es2022/dep.mjs`,
  },
  {
    cdn: jsdelivr,
    specifier: (id: string) => `/npm/${id}/dist/dep.js`,
    url: (id: string) => `https://cdn.jsdelivr.net/npm/${id}/dist/dep.js`,
  },
  {
    cdn: unpkg,
    specifier: (id: string) => `https://unpkg.com/${id}/dist/dep.js`,
    url: (id: string) => `https://unpkg.com/${id}/dist/dep.js`,
  },
];

describe.each(filePaths)(
  "a file of another package that a build names by path, on $cdn.label",
  ({ cdn, specifier, url }) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    const fileUrl = url("dep@1.2.0");
    const routes = () => [
      ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      cdnBody(cdn.buildUrl("lib@1.0.0"), libraryBody(specifier("dep@1.2.0"))),
      cdnBody(fileUrl, dependencyBody("1.2.0")),
    ];

    it("is used as written, and its version is reported as the second version of a shared package", async () => {
      serve(routes());
      const result = await buildCdnCaseWithWarnings(appSource, options);
      expect(valueOf(result)).toEqual(["1.4.0", "1.2.0"]);
      // The path is not rewritten: the file is a module of the bundle.
      expect(cdnModuleIds(result)).toEqual(
        [cdn.buildUrl("dep@1.4.0"), cdn.buildUrl("lib@1.0.0"), fileUrl].sort(),
      );
      expect(warningsOf(result)).toEqual([twoVersionsText]);
    });

    it('is a build error with duplicates: "error", and the file is not requested', async () => {
      serve(routes().filter((route) => route.url !== fileUrl));
      const failure = await buildFailureOf(appSource, { ...options, duplicates: "error" });
      expect(failure.errors.map(({ text }) => text)).toEqual([twoVersionsText]);
    });

    it('is silent with duplicates: "ignore"', async () => {
      serve(routes());
      const result = await buildCdnCase(appSource, { ...options, duplicates: "ignore" });
      expect(valueOf(result)).toEqual(["1.4.0", "1.2.0"]);
    });

    it("is not reported for a package that is not shared", async () => {
      // Two libraries bring two versions of a package that the app does not import.
      serve([
        cdnBody(cdn.buildUrl("lib@1.0.0"), libraryBody(specifier("dep@1.2.0"))),
        cdnBody(fileUrl, dependencyBody("1.2.0")),
        cdnBody(cdn.buildUrl("other-lib@1.0.0"), libraryBody(specifier("dep@2.0.0"))),
        cdnBody(url("dep@2.0.0"), dependencyBody("2.0.0")),
      ]);
      const result = await buildCdnCase(
        `
          import { libraryVersion } from "lib@1.0.0";
          import { libraryVersion as otherLibraryVersion } from "other-lib@1.0.0";
          export const actual = [libraryVersion, otherLibraryVersion];
        `,
        options,
      );
      expect(valueOf(result)).toEqual(["1.2.0", "2.0.0"]);
    });

    it("is not reported when its version is the one that the bundle has", async () => {
      serve([
        ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
        cdnBody(cdn.buildUrl("lib@1.0.0"), libraryBody(specifier("dep@1.4.0"))),
        cdnBody(url("dep@1.4.0"), dependencyBody("1.4.0")),
      ]);
      const result = await buildCdnCase(appSource, options);
      expect(valueOf(result)).toEqual(["1.4.0", "1.4.0"]);
    });

    it("is shared by a later range request, so that no CDN is asked what the range means", async () => {
      // The build names the file first and the range second. No route answers the range.
      serve([
        cdnBody(
          cdn.buildUrl("lib@1.0.0"),
          `${libraryBody(specifier("dep@1.2.0"))} import "${cdn.buildImport("dep@^1.0.0")}";`,
        ),
        cdnBody(fileUrl, dependencyBody("1.2.0")),
        ...syntheticPackage(cdn, "cdn-build", "dep@1.2.0", dependencyBody("1.2.0")),
      ]);
      const result = await buildCdnCase(
        'export { libraryVersion as actual } from "lib@1.0.0";',
        options,
      );
      expect(valueOf(result)).toBe("1.2.0");
      expect(cdnModuleIds(result)).toContain(cdn.buildUrl("dep@1.2.0"));
    });
  },
);

describe("what the plugin does not record", () => {
  it("a build file of the importing package itself", async () => {
    // The user imports a build of dep@1.2.0 by URL, which is no package request. Its build
    // file has the same package, so nothing is recorded, as before.
    const stubUrl = "https://esm.sh/dep@1.2.0?target=es2022";
    serve([
      ...syntheticPackage(esmSh, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      cdnBody(stubUrl, 'export * from "/dep@1.2.0/es2022/dep.mjs";'),
      cdnBody("https://esm.sh/dep@1.2.0/es2022/dep.mjs", dependencyBody("1.2.0")),
    ]);
    const result = await buildCdnCase(
      `
        import { version } from "dep@1.4.0";
        import { version as urlVersion } from "${stubUrl}";
        export const actual = [version, urlVersion];
      `,
      esmSh.options,
    );
    expect(valueOf(result)).toEqual(["1.4.0", "1.2.0"]);
  });

  it("a path whose version is a tag or a range", async () => {
    const fileUrl = "https://cdn.jsdelivr.net/npm/dep@1/dist/dep.js";
    serve([
      ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      cdnBody(jsdelivr.buildUrl("lib@1.0.0"), libraryBody("/npm/dep@1/dist/dep.js")),
      cdnBody(fileUrl, dependencyBody("1.2.0")),
    ]);
    const result = await buildCdnCase(appSource, jsdelivr.options);
    expect(valueOf(result)).toEqual(["1.4.0", "1.2.0"]);
  });

  it("a relative path, which names a file of the same build", async () => {
    serve([
      cdnBody(esmSh.buildUrl("lib@1.0.0"), 'export * from "/lib@1.0.0/es2022/lib.mjs";'),
      cdnBody("https://esm.sh/lib@1.0.0/es2022/lib.mjs", 'export * from "./chunk.mjs";'),
      cdnBody("https://esm.sh/lib@1.0.0/es2022/chunk.mjs", 'export const libraryVersion = "1";'),
    ]);
    const result = await buildCdnCase(
      'export { libraryVersion as actual } from "lib@1.0.0";',
      esmSh.options,
    );
    expect(valueOf(result)).toBe("1");
  });
});

describe("esm.sh's build of a renderer, which names its core by build file path", () => {
  // The shape of react-dom on esm.sh: the package URL re-exports a build file, and that file
  // imports /react@<version>/es2022/react.mjs.
  const renderer = (coreVersion: string) => [
    cdnBody(
      esmSh.buildUrl("renderer@19.1.0"),
      'export * from "/renderer@19.1.0/es2022/renderer.mjs";',
    ),
    cdnBody(
      "https://esm.sh/renderer@19.1.0/es2022/renderer.mjs",
      `export { version as coreOfRenderer } from "/core@${coreVersion}/es2022/core.mjs";`,
    ),
  ];
  const core = (version: string) => [
    cdnBody(esmSh.buildUrl(`core@${version}`), `export * from "/core@${version}/es2022/core.mjs";`),
    cdnBody(`https://esm.sh/core@${version}/es2022/core.mjs`, dependencyBody(version)),
  ];
  const source = `
    import { version } from "core";
    import { coreOfRenderer } from "renderer";
    export const actual = [version, coreOfRenderer];
  `;

  it("reports the two versions when the app pins the core to another version", async () => {
    serve([
      ...core("19.2.0"),
      ...renderer("19.1.0"),
      cdnBody("https://esm.sh/core@19.1.0/es2022/core.mjs", dependencyBody("19.1.0")),
    ]);
    const result = await buildCdnCaseWithWarnings(source, {
      cdn: "esm",
      versions: { core: "19.2.0", renderer: "19.1.0" },
    });
    expect(valueOf(result)).toEqual(["19.2.0", "19.1.0"]);
    // The importer is the package of the build file. The pin is the version of the path,
    // because the plugin cannot change the path.
    expect(warningsOf(result)).toEqual([
      'Two versions of one package are in the bundle: core@19.2.0, which <stdin> imports, and core@19.1.0, which renderer@19.1.0 imports. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "core": "19.1.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.',
    ]);
  });

  it("has one core with the pin that the report names", async () => {
    serve([...core("19.1.0"), ...renderer("19.1.0")]);
    const result = await buildCdnCase(source, {
      cdn: "esm",
      versions: { core: "19.1.0", renderer: "19.1.0" },
    });
    expect(valueOf(result)).toEqual(["19.1.0", "19.1.0"]);
    expect(cdnModuleIds(result)).toEqual(
      [
        esmSh.buildUrl("core@19.1.0"),
        "https://esm.sh/core@19.1.0/es2022/core.mjs",
        esmSh.buildUrl("renderer@19.1.0"),
        "https://esm.sh/renderer@19.1.0/es2022/renderer.mjs",
      ].sort(),
    );
  });
});

// `syntheticLibrary` is the shape of a build that names a package by URL, which is a package
// request and gets the version rule. It is the control for the cases above.
describe("the control: a package URL in a build is a request, and shares the app's version", () => {
  it("gives one version on esm.sh where the path above gives two", async () => {
    serve([
      ...syntheticPackage(esmSh, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      ...syntheticLibrary(
        esmSh,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: "1.2.0" },
        libraryBody,
      ),
    ]);
    const result = await buildCdnCase(appSource, esmSh.options);
    expect(valueOf(result)).toEqual(["1.4.0", "1.4.0"]);
  });
});
