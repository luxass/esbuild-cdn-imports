import type { BuildFailure, Plugin, PluginBuild } from "esbuild";
import { context } from "esbuild";
import { describe, expect, it } from "vitest";

import { createCdnImportsContext } from "../../src/cdn-imports-context";
import { isSharedPackage } from "../../src/duplicate-package-report";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { resolveCdnImportsOptions } from "../../src/plugin-options";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";
import {
  cdnModuleIds,
  syntheticCdns,
  syntheticImporterManifest,
  syntheticLibrary,
  syntheticManifest,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// A build that contains a package twice gets one report for that package: as two versions of a
// package that the app and a library must share, or as a CDN build and as published files. The
// `duplicates` option decides what a report is.
const serve = useCdnHttp();

function valueOf(result: { outputFiles?: { text: string }[] }): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function warningsOf(result: { warnings: { text: string }[] }): string[] {
  return result.warnings.map(({ text }) => text);
}

/** Runs a build that must fail and returns esbuild's failure with its errors and warnings. */
async function buildFailureOf(source: string, options: Options): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(source, options);
  } catch (error) {
    return error as BuildFailure;
  }
  throw new Error("Expected the build to fail");
}

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [
  (typeof syntheticCdns)[number],
  (typeof syntheticCdns)[number],
  (typeof syntheticCdns)[number],
];

describe("the report of two versions of one package", () => {
  const dependencyBody = (version: string) => `export const version = ${JSON.stringify(version)};`;
  const libraryBody = (dependencySpecifier: string) =>
    `export { version as libraryVersion } from ${JSON.stringify(dependencySpecifier)};`;
  const appSource = `
    import { version } from "dep";
    import { libraryVersion } from "lib@1.0.0";
    export const actual = [version, libraryVersion];
  `;
  const twoVersionsText =
    'Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports as dep@latest, and dep@2.1.0, which lib@1.0.0 imports. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "2.1.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.';

  describe.each(syntheticCdns)("on $label, where a build names another major version", (cdn) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    // The app gets dep@1.4.0 for `latest`. The CDN made the library's build against dep@2.1.0.
    const libraryBuild = syntheticLibrary(
      cdn,
      "cdn-build",
      "lib@1.0.0",
      { name: "dep", requested: "2.1.0" },
      libraryBody,
    );
    // Before the bundle gets a second major version, the plugin asks what the library declares.
    // Its range excludes the app's version.
    const libraryManifest = syntheticImporterManifest(cdn, "lib@1.0.0", {
      dependencies: { dep: "^2.0.0" },
    });
    const routes = () => [
      syntheticManifest(cdn, "dep", "latest", "1.4.0"),
      ...syntheticPackage(cdn, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      ...syntheticPackage(cdn, "cdn-build", "dep@2.1.0", dependencyBody("2.1.0")),
      ...libraryBuild,
      libraryManifest,
    ];

    it("is one warning by default, with both versions, both importers, and the pin to add", async () => {
      serve(routes());
      const result = await buildCdnCaseWithWarnings(appSource, options);
      expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
      expect(warningsOf(result)).toEqual([twoVersionsText]);
    });

    it("goes away with the pin that the report names, which gives one version", async () => {
      // A pin always applies to the app's own import, and the library's build names that version.
      // So no second major version is in sight, and the plugin asks nothing about the library.
      serve(
        routes().filter(
          (route) =>
            !route.url.includes("dep@1.4.0") &&
            !route.url.includes("dep@latest/package.json") &&
            route !== libraryManifest,
        ),
      );
      const result = await buildCdnCase(appSource, { ...options, versions: { dep: "2.1.0" } });
      expect(valueOf(result)).toEqual(["2.1.0", "2.1.0"]);
    });

    it('is the same warning with duplicates: "warn"', async () => {
      serve(routes());
      const result = await buildCdnCaseWithWarnings(appSource, { ...options, duplicates: "warn" });
      expect(warningsOf(result)).toEqual([twoVersionsText]);
    });

    it('is a build error with duplicates: "error"', async () => {
      // The build stops at the import that brings the second version, so that one is not loaded.
      serve(routes().filter(({ url }) => url !== cdn.buildUrl("dep@2.1.0")));
      const failure = await buildFailureOf(appSource, { ...options, duplicates: "error" });
      expect(failure.errors.map(({ text }) => text)).toEqual([twoVersionsText]);
      expect(warningsOf(failure)).toEqual([]);
    });

    it('is silent with duplicates: "ignore", and the bundle still has both versions', async () => {
      serve(routes());
      const result = await buildCdnCase(appSource, { ...options, duplicates: "ignore" });
      expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
      expect(cdnModuleIds(result)).toContain(cdn.buildUrl("dep@2.1.0"));
    });
  });

  it("names the package of an esm.sh build file as the importer, and the range that it asked for", async () => {
    const esm = "https://esm.sh";
    serve([
      syntheticManifest(esmSh, "dep", "latest", "1.4.0"),
      ...syntheticPackage(esmSh, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
      syntheticManifest(esmSh, "dep", "^2.0.0", "2.1.0"),
      ...syntheticPackage(esmSh, "cdn-build", "dep@2.1.0", dependencyBody("2.1.0")),
      // An esm.sh package URL re-exports a build file, and the build file imports the range.
      cdnBody(esmSh.buildUrl("lib@1.0.0"), 'export * from "/lib@1.0.0/es2022/lib.mjs";'),
      cdnBody(`${esm}/lib@1.0.0/es2022/lib.mjs`, libraryBody("/dep@^2.0.0?target=es2022")),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource, esmSh.options);
    expect(warningsOf(result)).toEqual([
      expect.stringContaining(
        "dep@1.4.0, which <stdin> imports as dep@latest, and dep@2.1.0, which lib@1.0.0 imports as dep@^2.0.0.",
      ),
    ]);
  });

  it("names the user's file by the name that esbuild has for it", async () => {
    serve([
      ...syntheticPackage(unpkg, "published", "dep@1.4.0", dependencyBody("1.4.0")),
      ...syntheticPackage(unpkg, "published", "dep@2.1.0", dependencyBody("2.1.0")),
    ]);
    const result = await buildCdnCaseWithWarnings("", unpkg.options, {
      stdin: {
        contents: 'import "dep@1.4.0"; import "dep@2.1.0";',
        sourcefile: "src/app.js",
      },
    });
    expect(warningsOf(result)).toEqual([
      expect.stringContaining(
        "dep@1.4.0, which src/app.js imports, and dep@2.1.0, which src/app.js imports.",
      ),
    ]);
    // Both importers follow a pin, so the report names the newer version.
    expect(warningsOf(result)).toEqual([
      expect.stringContaining('add versions: { "dep": "2.1.0" } to the plugin options.'),
    ]);
  });

  describe("only for a shared package", () => {
    // Two versions break things when the app and a library must use one instance of the
    // package. The app imports only "a" here. "a" imports dep@^1.0.0 and then "b", and "b"
    // imports dep@^2.0.0, so the build gets dep@1.4.0 first and dep@2.1.0 second in every run.
    const source =
      'import { first, second } from "a@1.0.0"; export const actual = [first, second];';
    const bothDependencyVersions = [
      syntheticManifest(unpkg, "dep", "^1.0.0", "1.4.0"),
      ...syntheticPackage(unpkg, "published", "dep@1.4.0", dependencyBody("1.4.0"), {
        manifest: false,
      }),
      syntheticManifest(unpkg, "dep", "^2.0.0", "2.1.0"),
      ...syntheticPackage(unpkg, "published", "dep@2.1.0", dependencyBody("2.1.0"), {
        manifest: false,
      }),
    ];
    const packageA = (fields: Record<string, unknown>) =>
      syntheticPackage(
        unpkg,
        "published",
        "a@1.0.0",
        'export { version as first } from "dep"; export { second } from "b";',
        { fields },
      );
    const packageB = (fields: Record<string, unknown>, body?: string) =>
      syntheticPackage(
        unpkg,
        "published",
        "b@1.0.0",
        body ?? 'export { version as second } from "dep";',
        { fields },
      );
    const regularDependencies = [
      ...packageA({ dependencies: { dep: "^1.0.0", b: "1.0.0" } }),
      ...packageB({ dependencies: { dep: "^2.0.0" } }),
      ...bothDependencyVersions,
    ];
    // Both importers are packages, so the pin in the report is the newer version.
    const reportOfBothLibraries =
      'Two versions of one package are in the bundle: dep@1.4.0, which a@1.0.0 imports as dep@^1.0.0, and dep@2.1.0, which b@1.0.0 imports as dep@^2.0.0. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "2.1.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.';

    describe("a regular dependency in two major versions, which npm installs in the same way", () => {
      it.each(["warn", "error"] as const)(
        "is not reported for published files with duplicates: %s",
        async (duplicates) => {
          serve(regularDependencies);
          // buildCdnCase fails on any warning, and esbuild rejects on any error.
          const result = await buildCdnCase(source, { ...unpkg.options, duplicates });
          expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        },
      );

      it.each(["warn", "error"] as const)(
        "is not reported for CDN builds with duplicates: %s",
        async (duplicates) => {
          serve([
            cdnBody(
              jsdelivr.buildUrl("a@1.0.0"),
              'export { version as first } from "/npm/dep@1.4.0/+esm"; export { second } from "/npm/b@1.0.0/+esm";',
            ),
            cdnBody(
              jsdelivr.buildUrl("b@1.0.0"),
              'export { version as second } from "/npm/dep@2.1.0/+esm";',
            ),
            ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
            ...syntheticPackage(jsdelivr, "cdn-build", "dep@2.1.0", dependencyBody("2.1.0")),
            // The plugin asks what "b" declares before it adds dep@2.1.0 beside dep@1.4.0.
            syntheticImporterManifest(jsdelivr, "b@1.0.0", { dependencies: { dep: "^2.0.0" } }),
          ]);
          const result = await buildCdnCase(source, { ...jsdelivr.options, duplicates });
          expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        },
      );
    });

    describe("a package that a file of the user imports", () => {
      // The app imports a file of dep, at any subpath, so dep is shared.
      const extraFile = cdnBody(unpkg.fileUrl("dep@2.1.0/extra.js"), "export const extra = 1;");
      const reportOfAppAndLibrary =
        'Two versions of one package are in the bundle: dep@2.1.0, which <stdin> imports, and dep@1.4.0, which a@1.0.0 imports as dep@^1.0.0. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "dep": "1.4.0" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.';
      const routesWithAppImport = () => [
        ...packageA({ dependencies: { dep: "^1.0.0", b: "1.0.0" } }),
        ...packageB({ dependencies: { dep: "^2.0.0" } }),
        syntheticManifest(unpkg, "dep", "^1.0.0", "1.4.0"),
        ...syntheticPackage(unpkg, "published", "dep@1.4.0", dependencyBody("1.4.0"), {
          manifest: false,
        }),
        // The app's exact version reads this manifest, and the range of "b" shares the version.
        ...syntheticPackage(unpkg, "published", "dep@2.1.0", dependencyBody("2.1.0")),
        extraFile,
      ];
      const sourceWithAppImport = `${source} import "dep@2.1.0/extra.js";`;

      it("is reported when a library brings the second version", async () => {
        serve(routesWithAppImport());
        const result = await buildCdnCaseWithWarnings(sourceWithAppImport, unpkg.options);
        expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        expect(warningsOf(result)).toEqual([reportOfAppAndLibrary]);
      });

      it('fails the build with duplicates: "error"', async () => {
        // The build stops at the import that brings the second version.
        serve(routesWithAppImport().filter(({ url }) => !url.includes("dep@1.4.0")));
        const failure = await buildFailureOf(sourceWithAppImport, {
          ...unpkg.options,
          duplicates: "error",
        });
        expect(failure.errors.map(({ text }) => text)).toEqual([reportOfAppAndLibrary]);
      });

      // A second file of the user that esbuild loads only after the build has both versions.
      // The route of dep@2.1.0 releases it, and that file is requested after its version is known.
      function lateUserFile(contents: string) {
        let release = () => {};
        const bothVersionsInBuild = new Promise<void>((resolve) => {
          release = resolve;
        });
        const plugin: Plugin = {
          name: "late-user-file",
          setup(build) {
            build.onResolve({ filter: /^\.\/late$/ }, () => ({
              path: "late.js",
              namespace: "late-user-file",
            }));
            build.onLoad({ filter: /.*/, namespace: "late-user-file" }, async () => {
              await bothVersionsInBuild;
              return { contents, loader: "js" };
            });
          },
        };
        const releasingRoutes = regularDependencies.map((route) =>
          route.url === unpkg.fileUrl("dep@2.1.0/index.js")
            ? {
                ...route,
                response: () => {
                  release();
                  return route.response();
                },
              }
            : route,
        );
        return { plugin, releasingRoutes };
      }
      const sourceWithLateFile = `${source} import "./late";`;

      it("is reported when the user's file is resolved after the build got both versions", async () => {
        const { plugin, releasingRoutes } = lateUserFile('import "dep@2.1.0";');
        serve(releasingRoutes);
        const result = await buildCdnCaseWithWarnings(sourceWithLateFile, unpkg.options, {
          plugins: [plugin, CDNImports(unpkg.options)],
        });
        expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        expect(warningsOf(result)).toEqual([reportOfBothLibraries]);
        // The report is written at the import that made the package shared.
        expect(result.warnings[0]?.location?.file).toBe("late-user-file:late.js");
      });

      it('fails the build then too with duplicates: "error"', async () => {
        const { plugin, releasingRoutes } = lateUserFile('import "dep@2.1.0";');
        serve(releasingRoutes);
        const failed = buildCdnCaseWithWarnings(sourceWithLateFile, unpkg.options, {
          plugins: [plugin, CDNImports({ ...unpkg.options, duplicates: "error" })],
        });
        await expect(failed).rejects.toMatchObject({
          errors: [{ text: reportOfBothLibraries }],
        });
      });
    });

    describe("a package that a published package declares as a peer dependency", () => {
      const peerDeclaredFirst = () => [
        // "a" declares dep as a peer, so dep is shared before "b" brings the second version.
        ...packageA({ peerDependencies: { dep: "^1.0.0" }, dependencies: { b: "1.0.0" } }),
        ...packageB({ dependencies: { dep: "^2.0.0" } }),
        ...bothDependencyVersions,
      ];
      const peerPackage = syntheticPackage(
        unpkg,
        "published",
        "c@1.0.0",
        'export { version as third } from "dep";',
        { fields: { peerDependencies: { dep: ">=1.0.0" } } },
      );
      const peerDeclaredLate = () => [
        ...packageA({ dependencies: { dep: "^1.0.0", b: "1.0.0" } }),
        // "b" imports dep and then "c". Only "c" declares dep as a peer, after both versions.
        ...packageB(
          { dependencies: { dep: "^2.0.0", c: "1.0.0" } },
          'export { version as second } from "dep"; export { third } from "c";',
        ),
        ...bothDependencyVersions,
        ...peerPackage,
      ];

      it("is reported when a later request brings the second version", async () => {
        serve(peerDeclaredFirst());
        const result = await buildCdnCaseWithWarnings(source, unpkg.options);
        expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        expect(warningsOf(result)).toEqual([reportOfBothLibraries]);
      });

      it('fails the build with duplicates: "error"', async () => {
        // The CDN says which version the range of "b" means, and the build stops there.
        serve(peerDeclaredFirst().filter(({ url }) => url !== unpkg.fileUrl("dep@2.1.0/index.js")));
        const failure = await buildFailureOf(source, { ...unpkg.options, duplicates: "error" });
        expect(failure.errors.map(({ text }) => text)).toEqual([reportOfBothLibraries]);
      });

      it("is reported when the peer is declared after the build got both versions", async () => {
        serve(peerDeclaredLate());
        const result = await buildCdnCaseWithWarnings(source, unpkg.options);
        expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        expect(warningsOf(result)).toEqual([reportOfBothLibraries]);
        // The report is written at the import of the package that declares the peer.
        expect(result.warnings[0]?.location?.lineText).toContain('from "c"');
      });

      it('fails the build then too with duplicates: "error"', async () => {
        // The build stops when it reads the manifest of "c", so the file of "c" is not requested.
        serve(peerDeclaredLate().filter(({ url }) => url !== unpkg.fileUrl("c@1.0.0/index.js")));
        const failure = await buildFailureOf(source, { ...unpkg.options, duplicates: "error" });
        expect(failure.errors.map(({ text }) => text)).toEqual([reportOfBothLibraries]);
      });
    });

    describe("a package that the versions option pins", () => {
      // The app does not import dep and no package declares it as a peer. The pin alone says
      // that the user wants one version, so the warning about a pin that cannot apply stays.
      const pinned = { ...unpkg.options, versions: { dep: "1.4.0" } };
      const pinCannotApply =
        '"versions" pins dep to 1.4.0, but b depends on dep@^2.0.0. The bundle contains that version for it as well.';
      const routesWithPin = () => [
        ...packageA({ dependencies: { dep: "^1.0.0", b: "1.0.0" } }),
        ...packageB({ dependencies: { dep: "^2.0.0" } }),
        // The pin serves the range of "a" without a request for the range.
        ...syntheticPackage(unpkg, "published", "dep@1.4.0", dependencyBody("1.4.0")),
        syntheticManifest(unpkg, "dep", "^2.0.0", "2.1.0"),
        ...syntheticPackage(unpkg, "published", "dep@2.1.0", dependencyBody("2.1.0"), {
          manifest: false,
        }),
      ];

      it("is reported by the warning that names the pin", async () => {
        serve(routesWithPin());
        const result = await buildCdnCaseWithWarnings(source, pinned);
        expect(valueOf(result)).toEqual(["1.4.0", "2.1.0"]);
        expect(warningsOf(result)).toEqual([pinCannotApply]);
      });

      it('fails the build with duplicates: "error"', async () => {
        serve(routesWithPin().filter(({ url }) => !/dep@(?:2\.1\.0|%5E2\.0\.0)\//u.test(url)));
        const failure = await buildFailureOf(source, { ...pinned, duplicates: "error" });
        expect(failure.errors.map(({ text }) => text)).toEqual([pinCannotApply]);
      });

      it("counts as shared for the general report as well", () => {
        const buildContext = createCdnImportsContext(
          { initialOptions: {} } as PluginBuild,
          resolveCdnImportsOptions({ versions: { dep: "^1.0.0" } }),
        );
        expect(isSharedPackage(buildContext, "dep")).toBe(true);
        expect(isSharedPackage(buildContext, "other")).toBe(false);
      });
    });
  });

  it("reports each package once, however many versions of it the build has", async () => {
    const versions = ["1.0.0", "2.0.0", "3.0.0"];
    serve(
      versions.flatMap((version) => [
        ...syntheticPackage(jsdelivr, "cdn-build", `dep@${version}`, dependencyBody(version)),
        ...syntheticPackage(jsdelivr, "cdn-build", `other@${version}`, dependencyBody(version)),
      ]),
    );
    const imports = versions.flatMap((version) => [
      `import "dep@${version}";`,
      `import "other@${version}";`,
    ]);
    const result = await buildCdnCaseWithWarnings(imports.join("\n"), jsdelivr.options);
    // esbuild resolves the imports of one file in source order, so the report names the first
    // two versions. The third version of each package adds no report.
    expect(warningsOf(result).sort()).toEqual([
      expect.stringContaining("dep@1.0.0, which <stdin> imports, and dep@2.0.0, which"),
      expect.stringContaining("other@1.0.0, which <stdin> imports, and other@2.0.0, which"),
    ]);
  });

  it("reports the package again in each build of one esbuild context", async () => {
    const watch = await context({
      stdin: { contents: 'import "dep@1.4.0"; import "dep@2.1.0"; require("dep@2.1.0");' },
      bundle: true,
      logLevel: "silent",
      write: false,
      plugins: [
        CDNImports({
          ...jsdelivr.options,
          // The cache is off: this test checks that a rebuild starts from no state of the build before,
          // and its request ledger proves it with a request for every file.
          cache: false,
          mode: "cdn-build",
          // The app imports the package, so its require() would get a view of the build. The
          // hook sends the require() to published files, which gives the second mode.
          resolvePackage: ({ kind }) =>
            kind === "require-call" ? { mode: "published" } : undefined,
        }),
      ],
    });
    try {
      for (const build of ["first", "second"]) {
        serve([
          ...syntheticPackage(jsdelivr, "cdn-build", "dep@1.4.0", dependencyBody("1.4.0")),
          ...syntheticPackage(jsdelivr, "cdn-build", "dep@2.1.0", dependencyBody("2.1.0")),
          ...syntheticPackage(jsdelivr, "published", "dep@2.1.0", "exports.version = 2;"),
        ]);
        const result = await watch.rebuild();
        expect(warningsOf(result).sort(), `${build} build`).toEqual([
          expect.stringContaining("Two modes of one package are in the bundle: dep@2.1.0"),
          expect.stringContaining("Two versions of one package are in the bundle: dep@"),
        ]);
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
  });

  describe("where the plugin knows the cause", () => {
    // The app pins styles to 6.2.1. The library needs styles 4, which the pin cannot replace.
    const stylesBody = (major: number) => `exports.major = ${major};`;
    const source = `
      import { major } from "styles";
      import { libraryMajor } from "wrap";
      export const actual = [major, libraryMajor];
    `;
    const versions = { styles: "6.2.1", wrap: "7.0.0" };

    const excludedByRange = {
      cause: "a pin that a dependency's range excludes",
      options: { ...unpkg.options, versions },
      routes: () => [
        ...syntheticPackage(unpkg, "published", "styles@6.2.1", stylesBody(6)),
        syntheticManifest(unpkg, "styles", "^4.0.0", "4.3.0"),
        ...syntheticPackage(unpkg, "published", "styles@4.3.0", stylesBody(4), {
          manifest: false,
        }),
        ...syntheticPackage(
          unpkg,
          "published",
          "wrap@7.0.0",
          'exports.libraryMajor = require("styles").major;',
          { fields: { dependencies: { styles: "^4.0.0" } } },
        ),
      ],
      text: '"versions" pins styles to 6.2.1, but wrap depends on styles@^4.0.0. The bundle contains that version for it as well.',
    };
    const builtAgainstAnotherMajor = {
      cause: "a CDN build that needs another major version",
      options: { ...jsdelivr.options, versions },
      routes: () => [
        cdnBody(jsdelivr.buildUrl("styles@6.2.1"), "export const major = 6;"),
        cdnBody(jsdelivr.buildUrl("styles@4.3.0"), "export const major = 4;"),
        cdnBody(
          jsdelivr.buildUrl("wrap@7.0.0"),
          'export { major as libraryMajor } from "/npm/styles@4.3.0/+esm";',
        ),
        // The plugin asks what the library declares before it gives up the pin. Its range
        // excludes the pinned version.
        syntheticImporterManifest(jsdelivr, "wrap@7.0.0", { dependencies: { styles: "^4.0.0" } }),
      ],
      text: '"versions" pins styles to 6.2.1, but a module built by the CDN imports styles@4.3.0. The bundle contains that version as well.',
    };

    describe.each([excludedByRange, builtAgainstAnotherMajor])("$cause", (conflict) => {
      const { options, routes, text } = conflict;

      it("prints the warning that names the cause, and no second warning for the two versions", async () => {
        serve(routes());
        const result = await buildCdnCaseWithWarnings(source, options);
        expect(valueOf(result)).toEqual([6, 4]);
        expect(warningsOf(result)).toEqual([text]);
      });

      it('makes that warning the build error with duplicates: "error"', async () => {
        // The build stops at the import that the pin cannot serve, so nothing is requested for it.
        serve(routes().filter(({ url }) => !/styles@(?:4\.3\.0|%5E4\.0\.0)\//u.test(url)));
        const failure = await buildFailureOf(source, { ...options, duplicates: "error" });
        expect(failure.errors.map(({ text }) => text)).toEqual([text]);
      });

      it('prints nothing with duplicates: "ignore"', async () => {
        serve(routes());
        const result = await buildCdnCase(source, { ...options, duplicates: "ignore" });
        expect(valueOf(result)).toEqual([6, 4]);
      });
    });
  });
});

describe("the report of one package as a CDN build and as published files", () => {
  // A require() of a shared package gets a CommonJS view of the build, so the bundle has one
  // copy and nothing to report: test/offline/shared-package-commonjs-view.test.ts. The report
  // is for a package that is not shared. Here the build of "built" names "pkg" and "lib" by
  // URL. "lib" is loaded as published files, and it requires "pkg" as a regular dependency.
  const twoModesText =
    'Two modes of one package are in the bundle: pkg@1.2.3 as a CDN build, which built@1.0.0 imports, and as published files, which lib@1.0.0 requires. A require() of a package that is not shared loads published files, so the bundle contains the package twice. To load the published files everywhere, add packages: { "pkg": { mode: "published" } } to the plugin options.';
  // The two copies each have their own state, which is the fault that the report is about.
  const source = `
    import { state, lib } from "built@1.0.0";
    lib.state.count += 42;
    export const actual = state.count;
  `;

  describe.each(syntheticCdns)("on $label", (cdn) => {
    const options: Options = {
      ...cdn.options,
      mode: "cdn-build",
      packages: { lib: { mode: "published" } },
    };
    // A file resolves its imports in source order, and "lib" is loaded after that. So the
    // require() in "lib" is the second request for "pkg" in every run.
    const builtBody = (...packageImports: string[]) =>
      [
        `export { state } from ${JSON.stringify(cdn.buildImport("pkg@1.2.3"))};`,
        ...packageImports.map((id) => `import ${JSON.stringify(cdn.buildImport(id))};`),
        `export { default as lib } from ${JSON.stringify(cdn.buildImport("lib@1.0.0"))};`,
      ].join("\n");
    const built = cdnBody(cdn.buildUrl("built@1.0.0"), builtBody());
    const packageBuild = cdnBody(cdn.buildUrl("pkg@1.2.3"), "export const state = { count: 0 };");
    const library = (body = 'exports.state = require("pkg").state;') =>
      syntheticPackage(cdn, "published", "lib@1.0.0", body, {
        fields: { dependencies: { pkg: "1.2.3" } },
      });
    const published = syntheticPackage(
      cdn,
      "published",
      "pkg@1.2.3",
      "exports.state = { count: 0 };",
    );

    it("is one warning by default, with the importer, the requirer, and the setting to add", async () => {
      serve([built, packageBuild, ...library(), ...published]);
      const result = await buildCdnCaseWithWarnings(source, options);
      expect(valueOf(result)).toBe(0);
      expect(warningsOf(result)).toEqual([twoModesText]);
    });

    it('is a build error with duplicates: "error"', async () => {
      // The build stops at the require(), and the published files of pkg are not loaded.
      serve([built, packageBuild, ...library()]);
      const failure = await buildFailureOf(source, { ...options, duplicates: "error" });
      expect(failure.errors.map(({ text }) => text)).toEqual([twoModesText]);
      expect(warningsOf(failure)).toEqual([]);
    });

    it('is silent with duplicates: "ignore", and the bundle still has both copies', async () => {
      serve([built, packageBuild, ...library(), ...published]);
      const result = await buildCdnCase(source, { ...options, duplicates: "ignore" });
      expect(valueOf(result)).toBe(0);
      expect(cdnModuleIds(result)).toEqual(
        [
          cdn.buildUrl("built@1.0.0"),
          cdn.buildUrl("pkg@1.2.3"),
          cdn.fileUrl("lib@1.0.0/index.js"),
          cdn.fileUrl("pkg@1.2.3/index.js"),
        ].sort(),
      );
    });

    it("goes away with the setting that the report names, which gives one copy", async () => {
      serve([built, ...library(), ...published]);
      const result = await buildCdnCase(source, {
        ...options,
        packages: { ...options.packages, pkg: { mode: "published" } },
      });
      expect(valueOf(result)).toBe(42);
      expect(cdnModuleIds(result)).toEqual(
        [
          cdn.buildUrl("built@1.0.0"),
          cdn.fileUrl("lib@1.0.0/index.js"),
          cdn.fileUrl("pkg@1.2.3/index.js"),
        ].sort(),
      );
    });

    it("goes away with a pin, which makes the package shared: the require() gets a view of the build", async () => {
      serve([built, packageBuild, ...library()]);
      const result = await buildCdnCase(source, { ...options, versions: { pkg: "1.2.3" } });
      expect(valueOf(result)).toBe(42);
      expect(cdnModuleIds(result)).toEqual(
        [
          cdn.buildUrl("built@1.0.0"),
          cdn.buildUrl("pkg@1.2.3"),
          cdn.fileUrl("lib@1.0.0/index.js"),
        ].sort(),
      );
    });

    it("names the file of the user whose require() the resolvePackage hook sends to published files", async () => {
      // The app imports the package, so it is shared. Only the hook gives its require()
      // published files, and the report does not call the package "not shared".
      serve([packageBuild, ...published]);
      const result = await buildCdnCaseWithWarnings(
        `import { state } from "pkg@1.2.3";
         require("pkg@1.2.3").state.count += 42;
         export const actual = state.count;`,
        {
          ...options,
          resolvePackage: ({ kind }) =>
            kind === "require-call" ? { mode: "published" } : undefined,
        },
      );
      expect(valueOf(result)).toBe(0);
      expect(warningsOf(result)).toEqual([
        'Two modes of one package are in the bundle: pkg@1.2.3 as a CDN build, which <stdin> imports, and as published files, which <stdin> requires. The CDN build and the published files are two modules, so the bundle contains the package twice. To load the published files everywhere, add packages: { "pkg": { mode: "published" } } to the plugin options.',
      ]);
    });

    it("reports the package once for several imports and several require() calls", async () => {
      serve([
        cdnBody(cdn.buildUrl("built@1.0.0"), builtBody("pkg@1.2.3/feature")),
        packageBuild,
        cdnBody(cdn.buildUrl("pkg@1.2.3/feature"), "export const feature = 1;"),
        ...library('exports.state = require("pkg").state; require("pkg/other.js");'),
        ...published,
        cdnBody(cdn.fileUrl("pkg@1.2.3/other.js"), "exports.other = 1;"),
      ]);
      const result = await buildCdnCaseWithWarnings(source, options);
      expect(warningsOf(result)).toEqual([twoModesText]);
    });
  });

  it("does not count a JSON file of the package on esm.sh, which is no JavaScript", async () => {
    serve([
      cdnBody(esmSh.buildUrl("pkg@1.2.3/data.json"), '{ "count": 40 }'),
      cdnManifest("https://esm.sh/pkg@1.2.3/package.json", {
        name: "pkg",
        version: "1.2.3",
        main: "./index.js",
      }),
      cdnBody(esmSh.fileUrl("pkg@1.2.3/index.js"), "exports.count = 2;"),
    ]);
    const result = await buildCdnCase(
      `import data from "pkg/data.json";
       export const actual = data.count + require("pkg").count;`,
      {
        ...esmSh.options,
        versions: { pkg: "1.2.3" },
        // The pin makes the package shared, so its require() would get a view of the build.
        // The hook gives it published files, beside the JSON file from a build URL.
        resolvePackage: ({ kind }) => (kind === "require-call" ? { mode: "published" } : undefined),
      },
    );
    expect(valueOf(result)).toBe(42);
  });

  it.each([
    { asset: "a JSON file", path: "data.json", body: '{ "count": 40 }', read: "asset.count" },
    {
      asset: "a stylesheet",
      path: "style.css",
      body: "a { top: 40px }",
      read: "asset.length + 25",
    },
  ])(
    "does not count $asset beside the package's build on jsDelivr, which builds only JavaScript",
    async ({ path, body, read }) => {
      const npm = "https://cdn.jsdelivr.net/npm";
      serve([
        cdnBody(jsdelivr.buildUrl("pkg@1.2.3"), "export const count = 2;"),
        // jsDelivr has no build for this path, so the plugin requests the published file.
        cdnManifest(`${npm}/pkg@1.2.3/package.json`, { name: "pkg", version: "1.2.3" }),
        cdnBody(`${npm}/pkg@1.2.3/${path}`, body),
      ]);
      const result = await buildCdnCase(
        `import asset from "pkg/${path}";
         import { count } from "pkg";
         export const actual = ${read} + count;`,
        { ...jsdelivr.options, versions: { pkg: "1.2.3" } },
        { loader: { ".css": "text" } },
      );
      expect(valueOf(result)).toBe(42);
    },
  );
});
