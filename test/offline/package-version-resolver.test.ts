import type { PluginBuild } from "esbuild";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { createCdnImportsContext } from "../../src/core/context/cdn-imports-context";
import { resolveCdnImportsOptions } from "../../src/core/options/plugin-options";
import type { PackageImporter } from "../../src/core/packages/package-importer";
import { cdnProviders } from "../../src/core/providers/cdn-provider-registry";
import {
  lookUpLockedPackageVersion,
  recordLockedPackageVersion,
} from "../../src/core/versions/package-version-lockfile";
import { resolvePackageVersion } from "../../src/core/versions/package-version-resolver";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import {
  buildCdnCase,
  buildCdnCaseWithWarnings,
  cdnModuleIds,
  readBuildValue,
  readWarningTexts,
} from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import {
  syntheticCdnModes,
  syntheticCdns,
  syntheticImporterManifest,
  syntheticLibrary,
  syntheticManifest,
  syntheticModuleId,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// The rule under test: every package request gets an exact version before its module ID is
// chosen, and one package gets one exact version in a build, unless two requests cannot share
// one. The request ledger is strict: each served route must be requested exactly once, so a
// manifest request that the rule saves, or a second copy of a package, fails the test.
const serve = useCdnHttp();

// The dependency holds one mutable object, as React holds its hook dispatcher. The library
// writes to it and the app reads it, so the app sees 42 only when both load one module.
const dependencyBody = (version: string) =>
  `export const state = { value: 0 }; export const version = ${JSON.stringify(version)};`;
const libraryBody = (dependencySpecifier: string) =>
  `import { state, version } from ${JSON.stringify(dependencySpecifier)};
   export const bump = () => { state.value = 42; return version; };`;
/** The result is: the app's version of dep, the library's version of dep, and the shared value. */
const appSource = (dependencySpecifier: string) =>
  `import { state, version } from ${JSON.stringify(dependencySpecifier)};
   import { bump } from "lib@1.0.0";
   export const actual = [version, bump(), state.value];`;

describe.each(syntheticCdnModes)("the version rule on $name in mode $mode", ({ cdn, mode }) => {
  const options: Options = { ...cdn.options, mode };
  const dependency = (version: string, manifest = true) =>
    syntheticPackage(cdn, mode, `dep@${version}`, dependencyBody(version), { manifest });
  const dependencyId = (version: string) => syntheticModuleId(cdn, mode, `dep@${version}`);
  const libraryId = syntheticModuleId(cdn, mode, "lib@1.0.0");
  const library = (requested: string, declared = true) =>
    syntheticLibrary(cdn, mode, "lib@1.0.0", { name: "dep", requested, declared }, libraryBody);

  it("step 1: applies a versions pin before it looks at the version in the import", async () => {
    serve(dependency("1.4.0"));
    const result = await buildCdnCase('export { version as actual } from "dep@^2.0.0";', {
      ...options,
      versions: { dep: "1.4.0" },
    });
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0")]);
  });

  it("step 2: uses an exact version as written and asks the CDN nothing about it", async () => {
    serve(dependency("1.4.0"));
    const result = await buildCdnCase('export { version as actual } from "dep@1.4.0";', options);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0")]);
  });

  it.each([
    { kind: "no version, which means the tag latest", specifier: "dep", requested: "latest" },
    { kind: "a tag", specifier: "dep@next", requested: "next" },
    { kind: "a range", specifier: "dep@^1.0.0", requested: "^1.0.0" },
    { kind: "a partial version", specifier: "dep@1", requested: "1" },
  ])(
    "step 4: asks the CDN once for $kind and names the exact version in the module ID",
    async ({ specifier, requested }) => {
      serve([
        syntheticManifest(cdn, "dep", requested, "1.4.0"),
        // Published files need the manifest of dep@1.4.0, and the answer above is that manifest.
        ...dependency("1.4.0", false),
      ]);
      const result = await buildCdnCase(
        `export { version as actual } from ${JSON.stringify(specifier)};`,
        options,
      );
      expect(readBuildValue(result)).toBe("1.4.0");
      expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0")]);
    },
  );

  it("step 3: a range shares the version that the build already has, without a request", async () => {
    serve([
      syntheticManifest(cdn, "dep", "latest", "1.4.0"),
      ...dependency("1.4.0", false),
      ...library("^1.0.0"),
    ]);
    const result = await buildCdnCase(appSource("dep"), options);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0", 42]);
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0"), libraryId].sort());
  });

  it("step 3: a range shares a version that the app wrote as an exact version", async () => {
    // The CDN would answer ^1.0.0 with a newer version; the build's own version wins.
    serve([...dependency("1.2.0"), ...library("^1.0.0")]);
    const result = await buildCdnCase(appSource("dep@1.2.0"), options);
    expect(readBuildValue(result)).toEqual(["1.2.0", "1.2.0", 42]);
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.2.0"), libraryId].sort());
  });

  it("step 3: a tag shares the version that the same tag got earlier in the build", async () => {
    serve([
      syntheticManifest(cdn, "dep", "next", "2.0.0-beta.3"),
      ...dependency("2.0.0-beta.3", false),
      ...library("next"),
    ]);
    const result = await buildCdnCase(appSource("dep@next"), options);
    expect(readBuildValue(result)).toEqual(["2.0.0-beta.3", "2.0.0-beta.3", 42]);
    expect(cdnModuleIds(result)).toEqual([dependencyId("2.0.0-beta.3"), libraryId].sort());
  });

  it("step 3: a tag does not share a version that another request gave the build", async () => {
    // Only the CDN knows what a tag means, so the tag is asked, and here it means another version.
    serve([
      ...dependency("1.4.0"),
      syntheticManifest(cdn, "dep", "latest", "1.5.0"),
      ...dependency("1.5.0", false),
      ...library("latest", false),
    ]);
    const result = await buildCdnCase(appSource("dep@1.4.0"), {
      ...options,
      duplicates: "ignore",
    });
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.5.0", 0]);
    expect(cdnModuleIds(result)).toEqual(
      [dependencyId("1.4.0"), dependencyId("1.5.0"), libraryId].sort(),
    );
  });

  it.each([
    { order: "the lower version first", first: "1.2.0", second: "1.4.0" },
    { order: "the higher version first", first: "1.4.0", second: "1.2.0" },
  ])(
    "step 3: a range shares the highest version that satisfies it, with $order",
    async (versions) => {
      const { first, second } = versions;
      serve([...dependency(first), ...dependency(second), ...library("^1.0.0")]);
      const result = await buildCdnCase(
        `import { version as first } from "dep@${first}";
       import { version as second } from "dep@${second}";
       import { bump } from "lib@1.0.0";
       export const actual = [first, second, bump()];`,
        { ...options, duplicates: "ignore" },
      );
      expect(readBuildValue(result)).toEqual([first, second, "1.4.0"]);
      expect(cdnModuleIds(result)).toEqual(
        [dependencyId("1.2.0"), dependencyId("1.4.0"), libraryId].sort(),
      );
    },
  );

  it("step 3: a range does not share a version of another major line", async () => {
    serve([
      ...dependency("2.0.0"),
      syntheticManifest(cdn, "dep", "^1.0.0", "1.4.0"),
      ...dependency("1.4.0", false),
      ...library("^1.0.0"),
    ]);
    const result = await buildCdnCase(appSource("dep@2.0.0"), {
      ...options,
      duplicates: "ignore",
    });
    expect(readBuildValue(result)).toEqual(["2.0.0", "1.4.0", 0]);
    expect(cdnModuleIds(result)).toEqual(
      [dependencyId("1.4.0"), dependencyId("2.0.0"), libraryId].sort(),
    );
  });

  it("step 5: keeps the tag when the manifest has no version, and warns", async () => {
    serve([
      syntheticManifest(cdn, "dep", "next", undefined),
      // Published files use this same manifest, so no second manifest is served.
      ...dependency("next", false),
    ]);
    const result = await buildCdnCaseWithWarnings(
      'export { version as actual } from "dep@next";',
      options,
    );
    expect(readBuildValue(result)).toBe("next");
    expect(cdnModuleIds(result)).toEqual([dependencyId("next")]);
    expect(readWarningTexts(result)).toEqual([
      `Could not read the exact version of dep@next from ${cdn.label}. If another module imports dep by its exact version, the bundle will contain two copies. Pin it with the "versions" option.`,
    ]);
  });

  it("step 5: keeps the tag when the manifest cannot be read, and warns once", async () => {
    // Published files have no entry without a manifest, so the plugin requests the package
    // path as written. That warning names the same cause and what follows from it.
    const asWritten = mode === "cdn-build" ? cdn.buildUrl("dep@next") : cdn.fileUrl("dep@next");
    serve([
      {
        url: `${cdn.base}/dep@next/package.json`,
        response: () => new HttpResponse(null, { status: 404 }),
      },
      { url: asWritten, response: () => HttpResponse.text(dependencyBody("next")) },
    ]);
    const result = await buildCdnCaseWithWarnings(
      'export { version as actual } from "dep@next";',
      options,
    );
    expect(readBuildValue(result)).toBe("next");
    expect(cdnModuleIds(result)).toEqual([asWritten]);
    expect(readWarningTexts(result)).toEqual([
      expect.stringContaining(
        mode === "cdn-build"
          ? `Could not read the exact version of dep@next from ${cdn.label}`
          : "Could not read package.json of dep@next",
      ),
    ]);
  });

  it("forgets the versions of one build when the same esbuild context builds again", async () => {
    const watch = await context({
      stdin: { contents: appSource("dep") },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      metafile: true,
      write: false,
      // The cache is off: this test checks that a rebuild starts from no state of the build before,
      // and its request ledger proves it with a request for every file.
      plugins: [CDNImports({ ...options, cache: false })],
    });
    try {
      for (const latest of ["1.4.0", "1.5.0"]) {
        serve([
          syntheticManifest(cdn, "dep", "latest", latest),
          ...dependency(latest, false),
          ...library("^1.0.0"),
        ]);
        const result = await watch.rebuild();
        // A version that was kept from the first build would be a second copy in the second
        // one: the range would share it, or the new version would be reported beside it.
        expect(readWarningTexts(result)).toEqual([]);
        expect(readBuildValue(result)).toEqual([latest, latest, 42]);
        expect(cdnModuleIds(result)).toEqual([dependencyId(latest), libraryId].sort());
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
  });
});

describe.each(syntheticCdns)("an exact version that a build of $label names", (cdn) => {
  const options: Options = { ...cdn.options, mode: "cdn-build" };
  const dependency = (version: string) =>
    syntheticPackage(cdn, "cdn-build", `dep@${version}`, dependencyBody(version));
  const dependencyId = (version: string) => cdn.buildUrl(`dep@${version}`);
  const libraryId = cdn.buildUrl("lib@1.0.0");
  /** A build of lib that the CDN made against this exact version of dep. */
  const libraryBuiltAgainst = (version: string) =>
    syntheticLibrary(
      cdn,
      "cdn-build",
      "lib@1.0.0",
      { name: "dep", requested: version },
      libraryBody,
    );

  it.each([
    { line: "an older version on the same major line", app: "1.4.0", built: "1.2.0" },
    { line: "a newer version on the same major line", app: "1.4.0", built: "1.9.0" },
    { line: "the same minor line below 1.0.0", app: "0.5.9", built: "0.5.1" },
  ])("gives way to the app's version for $line", async ({ app, built }) => {
    serve([
      syntheticManifest(cdn, "dep", "latest", app),
      ...dependency(app),
      ...libraryBuiltAgainst(built),
    ]);
    const result = await buildCdnCase(appSource("dep"), options);
    expect(readBuildValue(result)).toEqual([app, app, 42]);
    expect(cdnModuleIds(result)).toEqual([dependencyId(app), libraryId].sort());
  });

  it.each([
    { line: "another major line", app: "1.4.0", built: "2.1.0" },
    { line: "another minor line below 1.0.0", app: "0.5.9", built: "0.4.2" },
  ])("stays, as a second version, for $line", async ({ app, built }) => {
    serve([
      syntheticManifest(cdn, "dep", "latest", app),
      ...dependency(app),
      ...dependency(built),
      ...libraryBuiltAgainst(built),
      // The plugin asks what the library declares. Its range excludes the app's version.
      syntheticImporterManifest(cdn, "lib@1.0.0", { dependencies: { dep: `^${built}` } }),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource("dep"), options);
    expect(readBuildValue(result)).toEqual([app, built, 0]);
    expect(cdnModuleIds(result)).toEqual(
      [dependencyId(app), dependencyId(built), libraryId].sort(),
    );
    expect(readWarningTexts(result)).toEqual([
      expect.stringContaining(
        `Two versions of one package are in the bundle: dep@${app}, which <stdin> imports as dep@latest, and dep@${built}, which lib@1.0.0 imports.`,
      ),
    ]);
  });

  it("gives way to the highest version that the build has on its major line", async () => {
    serve([...dependency("1.2.0"), ...dependency("1.4.0"), ...libraryBuiltAgainst("1.3.0")]);
    const result = await buildCdnCase(
      `import { version as low } from "dep@1.2.0";
       import { version as high } from "dep@1.4.0";
       import { bump } from "lib@1.0.0";
       export const actual = [low, high, bump()];`,
      { ...options, duplicates: "ignore" },
    );
    expect(readBuildValue(result)).toEqual(["1.2.0", "1.4.0", "1.4.0"]);
  });

  it("is used as written when the build has no version of the package yet", async () => {
    serve([...dependency("1.2.0"), ...libraryBuiltAgainst("1.2.0")]);
    const result = await buildCdnCase(
      'import { bump } from "lib@1.0.0"; export const actual = bump();',
      options,
    );
    expect(readBuildValue(result)).toBe("1.2.0");
    expect(cdnModuleIds(result)).toEqual([dependencyId("1.2.0"), libraryId].sort());
  });

  it("gives way to the app's version when the package's own plan is published files", async () => {
    serve([
      syntheticManifest(cdn, "dep", "latest", "1.4.0"),
      ...syntheticPackage(cdn, "published", "dep@1.4.0", dependencyBody("1.4.0"), {
        manifest: false,
      }),
      ...libraryBuiltAgainst("1.2.0"),
    ]);
    const result = await buildCdnCase(appSource("dep"), {
      ...options,
      packages: { dep: { mode: "published" } },
    });
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0", 42]);
    expect(cdnModuleIds(result)).toEqual([cdn.fileUrl("dep@1.4.0/index.js"), libraryId].sort());
  });
});

// A build URL carries the exact version that the CDN chose, and no range. Where that version is
// on another major line than the version in the bundle, the plugin asks the importing package
// what it declares, before the bundle gets a second major version. The ledger is strict, so a
// test that serves no `package.json` of the library proves that the plugin did not ask.
describe.each(syntheticCdns)(
  "an exact version on another major line that a build of $label names",
  (cdn) => {
    const options: Options = { ...cdn.options, mode: "cdn-build" };
    const dependency = (version: string) =>
      syntheticPackage(cdn, "cdn-build", `dep@${version}`, dependencyBody(version));
    const dependencyId = (version: string) => cdn.buildUrl(`dep@${version}`);
    const libraryId = cdn.buildUrl("lib@1.0.0");
    /** A build of lib that the CDN made against dep@2.1.0. */
    const libraryBuiltAgainstNextMajor = () =>
      syntheticLibrary(
        cdn,
        "cdn-build",
        "lib@1.0.0",
        { name: "dep", requested: "2.1.0" },
        libraryBody,
      );
    /** The app gets dep@1.4.0 for `latest`. */
    const appDependency = () => [
      syntheticManifest(cdn, "dep", "latest", "1.4.0"),
      ...dependency("1.4.0"),
    ];
    const twoVersions = expect.stringContaining(
      "Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports as dep@latest, and dep@2.1.0, which lib@1.0.0 imports.",
    );

    it.each(["dependencies", "optionalDependencies", "peerDependencies"])(
      "gives way to the app's version when the library's %s accept it",
      async (field) => {
        serve([
          ...appDependency(),
          ...libraryBuiltAgainstNextMajor(),
          syntheticImporterManifest(cdn, "lib@1.0.0", { [field]: { dep: ">=1.0.0" } }),
          // No route serves dep@2.1.0: the bundle does not get it.
        ]);
        const result = await buildCdnCase(appSource("dep"), options);
        expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0", 42]);
        expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0"), libraryId].sort());
      },
    );

    it.each([
      { name: "a range for the next major line", fields: { dependencies: { dep: "^2.0.0" } } },
      // As @preact/signals@1.3.2 declares preact 10.x, which Preact 11 does not satisfy.
      { name: "a peer range for one major line", fields: { peerDependencies: { dep: "2.x" } } },
      { name: "an exact version", fields: { dependencies: { dep: "2.1.0" } } },
      { name: "a tag", fields: { dependencies: { dep: "next" } } },
      {
        name: "a range that a CDN cannot resolve",
        fields: { dependencies: { dep: "file:../dep" } },
      },
      {
        name: "an npm: alias of another package",
        fields: { dependencies: { dep: "npm:other@>=1.0.0" } },
      },
      { name: "nothing for the package", fields: { dependencies: { other: ">=1.0.0" } } },
      { name: "no dependencies at all", fields: {} },
    ])("stays, as a second version, when the library declares $name", async ({ fields }) => {
      serve([
        ...appDependency(),
        ...dependency("2.1.0"),
        ...libraryBuiltAgainstNextMajor(),
        syntheticImporterManifest(cdn, "lib@1.0.0", fields),
      ]);
      const result = await buildCdnCaseWithWarnings(appSource("dep"), options);
      expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0", 0]);
      expect(cdnModuleIds(result)).toEqual(
        [dependencyId("1.4.0"), dependencyId("2.1.0"), libraryId].sort(),
      );
      expect(readWarningTexts(result)).toEqual([twoVersions]);
    });

    it.each([
      { name: "is not found", response: () => new HttpResponse(null, { status: 404 }) },
      { name: "is not JSON", response: () => HttpResponse.text("not json") },
    ])(
      "stays, as a second version, when the package.json of the library $name",
      async ({ response }) => {
        serve([
          ...appDependency(),
          ...dependency("2.1.0"),
          ...libraryBuiltAgainstNextMajor(),
          { url: `${cdn.base}/lib@1.0.0/package.json`, response },
        ]);
        const result = await buildCdnCaseWithWarnings(appSource("dep"), options);
        expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0", 0]);
        expect(readWarningTexts(result)).toEqual([twoVersions]);
      },
    );

    it("stays, as a second version, when the URL of the importing build names no exact version", async () => {
      // The user wrote the URL of the build, with a range. No one `package.json` belongs to it,
      // so the plugin asks for none: the ledger serves no `package.json` of lib.
      const libraryUrl = cdn.buildUrl("lib@1");
      serve([
        ...appDependency(),
        ...dependency("2.1.0"),
        {
          url: libraryUrl,
          response: () => HttpResponse.text(libraryBody(cdn.buildImport("dep@2.1.0"))),
        },
      ]);
      const result = await buildCdnCaseWithWarnings(
        `import { state, version } from "dep";
         import { bump } from ${JSON.stringify(libraryUrl)};
         export const actual = [version, bump(), state.value];`,
        options,
      );
      expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0", 0]);
      expect(readWarningTexts(result)).toEqual([
        expect.stringContaining("dep@2.1.0, which lib@1 imports."),
      ]);
    });

    it("applies to a subpath of the package", async () => {
      serve([
        ...appDependency(),
        {
          url: libraryId,
          response: () => HttpResponse.text(libraryBody(cdn.buildImport("dep@2.1.0/feature"))),
        },
        syntheticImporterManifest(cdn, "lib@1.0.0", { peerDependencies: { dep: ">=1.0.0" } }),
        {
          url: cdn.buildUrl("dep@1.4.0/feature"),
          response: () =>
            HttpResponse.text('export const state = {}; export const version = "1.4.0 feature";'),
        },
      ]);
      const result = await buildCdnCase(
        `import { version } from "dep";
         import { bump } from "lib@1.0.0";
         export const actual = [version, bump()];`,
        options,
      );
      expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0 feature"]);
      expect(cdnModuleIds(result)).toEqual(
        [dependencyId("1.4.0"), cdn.buildUrl("dep@1.4.0/feature"), libraryId].sort(),
      );
    });

    it("prefers the highest version in the build that the library's range accepts", async () => {
      serve([
        ...dependency("1.2.0"),
        ...dependency("1.4.0"),
        ...dependency("3.0.0"),
        ...libraryBuiltAgainstNextMajor(),
        syntheticImporterManifest(cdn, "lib@1.0.0", { dependencies: { dep: ">=1.0.0 <3.0.0" } }),
      ]);
      const result = await buildCdnCase(
        `import { version as low } from "dep@1.2.0";
         import { version as middle } from "dep@1.4.0";
         import { version as high } from "dep@3.0.0";
         import { bump } from "lib@1.0.0";
         export const actual = [low, middle, high, bump()];`,
        { ...options, duplicates: "ignore" },
      );
      expect(readBuildValue(result)).toEqual(["1.2.0", "1.4.0", "3.0.0", "1.4.0"]);
    });

    it("asks nothing of the library when the build has no version of the package yet", async () => {
      // No `package.json` of lib is served.
      serve([...dependency("2.1.0"), ...libraryBuiltAgainstNextMajor()]);
      const result = await buildCdnCase(
        'import { bump } from "lib@1.0.0"; export const actual = bump();',
        options,
      );
      expect(readBuildValue(result)).toBe("2.1.0");
    });

    it("asks nothing of the library when the build has a version on the same major line", async () => {
      // No `package.json` of lib is served.
      serve([
        syntheticManifest(cdn, "dep", "latest", "2.6.0"),
        ...dependency("2.6.0"),
        ...libraryBuiltAgainstNextMajor(),
      ]);
      const result = await buildCdnCase(appSource("dep"), options);
      expect(readBuildValue(result)).toEqual(["2.6.0", "2.6.0", 42]);
    });

    it("reads the package.json of the library once for two packages that its build names", async () => {
      serve([
        ...appDependency(),
        syntheticManifest(cdn, "other", "latest", "1.7.0"),
        ...syntheticPackage(cdn, "cdn-build", "other@1.7.0", dependencyBody("other 1.7.0")),
        {
          url: libraryId,
          response: () =>
            HttpResponse.text(
              `export { version as libraryDep } from ${JSON.stringify(cdn.buildImport("dep@2.1.0"))};
               export { version as libraryOther } from ${JSON.stringify(cdn.buildImport("other@3.0.0"))};`,
            ),
        },
        // One route, and the ledger fails on a second request for it.
        syntheticImporterManifest(cdn, "lib@1.0.0", {
          peerDependencies: { dep: ">=1.0.0", other: ">=1.0.0" },
        }),
      ]);
      const result = await buildCdnCase(
        `import { version as dep } from "dep";
         import { version as other } from "other";
         import { libraryDep, libraryOther } from "lib@1.0.0";
         export const actual = [dep, other, libraryDep, libraryOther];`,
        options,
      );
      expect(readBuildValue(result)).toEqual(["1.4.0", "other 1.7.0", "1.4.0", "other 1.7.0"]);
    });

    describe("with a versions pin on another major line", () => {
      const pinned: Options = { ...options, versions: { dep: "1.4.0" } };
      const pinCannotApply =
        '"versions" pins dep to 1.4.0, but a module built by the CDN imports dep@2.1.0. The bundle contains that version as well.';

      it("applies the pin when the library's range accepts it", async () => {
        serve([
          ...dependency("1.4.0"),
          ...libraryBuiltAgainstNextMajor(),
          syntheticImporterManifest(cdn, "lib@1.0.0", { peerDependencies: { dep: ">=1.0.0" } }),
        ]);
        const result = await buildCdnCase(appSource("dep"), pinned);
        expect(readBuildValue(result)).toEqual(["1.4.0", "1.4.0", 42]);
        expect(cdnModuleIds(result)).toEqual([dependencyId("1.4.0"), libraryId].sort());
      });

      it("applies the pin when the app itself does not import the package", async () => {
        serve([
          ...dependency("1.4.0"),
          ...libraryBuiltAgainstNextMajor(),
          syntheticImporterManifest(cdn, "lib@1.0.0", { dependencies: { dep: ">=1.0.0" } }),
        ]);
        const result = await buildCdnCase(
          'import { bump } from "lib@1.0.0"; export const actual = bump();',
          pinned,
        );
        expect(readBuildValue(result)).toBe("1.4.0");
      });

      it("keeps the version of the build, with the warning that names the pin, when the library's range excludes it", async () => {
        serve([
          ...dependency("1.4.0"),
          ...dependency("2.1.0"),
          ...libraryBuiltAgainstNextMajor(),
          syntheticImporterManifest(cdn, "lib@1.0.0", { peerDependencies: { dep: "^2.0.0" } }),
        ]);
        const result = await buildCdnCaseWithWarnings(appSource("dep"), pinned);
        expect(readBuildValue(result)).toEqual(["1.4.0", "2.1.0", 0]);
        expect(readWarningTexts(result)).toEqual([pinCannotApply]);
      });
    });
  },
);

describe.each(syntheticCdns)("an exact version that a published file on $label names", (cdn) => {
  const options: Options = { ...cdn.options, mode: "published" };

  it("stays as written beside the app's version, because the package's author chose it", async () => {
    serve([
      syntheticManifest(cdn, "dep", "latest", "1.4.0"),
      ...syntheticPackage(cdn, "published", "dep@1.4.0", dependencyBody("1.4.0"), {
        manifest: false,
      }),
      ...syntheticPackage(cdn, "published", "dep@1.2.0", dependencyBody("1.2.0")),
      ...syntheticLibrary(
        cdn,
        "published",
        "lib@1.0.0",
        { name: "dep", requested: "1.2.0" },
        libraryBody,
      ),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource("dep"), options);
    expect(readBuildValue(result)).toEqual(["1.4.0", "1.2.0", 0]);
    expect(readWarningTexts(result)).toEqual([
      expect.stringContaining(
        "Two versions of one package are in the bundle: dep@1.4.0, which <stdin> imports as dep@latest, and dep@1.2.0, which lib@1.0.0 imports.",
      ),
    ]);
  });

  it("keeps the manifest that answers a range for the exact version too, so both cost one request", async () => {
    serve([
      // The package imports a file of itself by its own name, which means its exact version.
      syntheticManifest(cdn, "dep", "^1.0.0", "1.4.0"),
      {
        url: cdn.fileUrl("dep@1.4.0/index.js"),
        response: () => HttpResponse.text('export { version } from "dep/feature.js";'),
      },
      {
        url: cdn.fileUrl("dep@1.4.0/feature.js"),
        response: () => HttpResponse.text(dependencyBody("1.4.0")),
      },
    ]);
    const result = await buildCdnCase('export { version as actual } from "dep@^1.0.0";', options);
    expect(readBuildValue(result)).toBe("1.4.0");
    expect(cdnModuleIds(result)).toEqual(
      [cdn.fileUrl("dep@1.4.0/feature.js"), cdn.fileUrl("dep@1.4.0/index.js")].sort(),
    );
  });
});

// These cases call the resolver directly, because esbuild decides the order of two requests in
// a real build. `package-version-lockfile.test.ts` covers the version lock with a lockfile.
describe.each(syntheticCdns)("the version resolver on $label, called directly", (cdn) => {
  const cdnName = cdn.options.cdn ?? "esm";
  const provider = cdnProviders[cdnName];
  const createContext = () =>
    createCdnImportsContext(
      { initialOptions: {} } as PluginBuild,
      resolveCdnImportsOptions(cdn.options),
    );
  const app: PackageImporter = { origin: "user-file", label: "src/app.js" };
  const libraryBuild: PackageImporter = { origin: "cdn-build-url", label: "lib@1.0.0" };

  it("lets a request wait for an earlier one of the same package, so that it can share its version", async () => {
    serve([syntheticManifest(cdn, "dep", "latest", "1.4.0")]);
    const buildContext = createContext();
    // The library's build names dep@1.2.0 while the CDN has not yet answered the app's tag.
    const [appVersion, libraryVersion] = await Promise.all([
      resolvePackageVersion(buildContext, provider, {
        name: "dep",
        requested: "latest",
        importer: app,
      }),
      resolvePackageVersion(buildContext, provider, {
        name: "dep",
        requested: "1.2.0",
        importer: libraryBuild,
      }),
    ]);
    expect(appVersion).toEqual({ version: "1.4.0" });
    expect(libraryVersion).toEqual({ version: "1.4.0" });
  });

  it("looks a tag up in the version lock before it asks the CDN: the seam for a lockfile", async () => {
    // No route is served, so a request to the CDN would fail the test.
    const buildContext = createContext();
    const { versionLock } = buildContext.buildPackageVersions;
    recordLockedPackageVersion(versionLock, "dep", "latest", "1.4.0");
    const resolution = await resolvePackageVersion(buildContext, provider, {
      name: "dep",
      requested: "latest",
      importer: app,
    });
    expect(resolution).toEqual({ version: "1.4.0" });
  });

  it("records the CDN's answer for a range in the version lock, by name and range", async () => {
    serve([syntheticManifest(cdn, "dep", "^1.0.0", "1.4.0")]);
    const buildContext = createContext();
    const { versionLock } = buildContext.buildPackageVersions;
    await resolvePackageVersion(buildContext, provider, {
      name: "dep",
      requested: "^1.0.0",
      importer: app,
    });
    expect(lookUpLockedPackageVersion(versionLock, "dep", "^1.0.0")).toBe("1.4.0");
    expect(lookUpLockedPackageVersion(versionLock, "dep", "latest")).toBeUndefined();
    expect(lookUpLockedPackageVersion(versionLock, "other", "^1.0.0")).toBeUndefined();
  });

  it("records nothing in the version lock when the CDN gives no exact version", async () => {
    serve([syntheticManifest(cdn, "dep", "next", undefined)]);
    const buildContext = createContext();
    const resolution = await resolvePackageVersion(buildContext, provider, {
      name: "dep",
      requested: "next",
      importer: app,
    });
    expect(resolution).toEqual({ version: "next", unresolved: "manifest-without-version" });
    expect(buildContext.buildPackageVersions.versionLock.lockedVersions.size).toBe(0);
  });
});
