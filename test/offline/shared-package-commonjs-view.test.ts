import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadSharedPackageCommonJsView,
  resolveCdnBuildOfCommonJsView,
  SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
  writeCommonJsViewOfCdnBuild,
} from "#core/load/commonjs-view";
import type { BuildResult } from "esbuild";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import {
  buildCdnCase,
  buildCdnCaseWithWarnings,
  cdnModuleIds,
  importEsmText,
  readBuildValue,
  readWarningTexts,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import type { SyntheticCdn } from "./synthetic-cdn-packages";
import { syntheticCdns, syntheticManifest, syntheticPackage } from "./synthetic-cdn-packages";

// The rule under test: a require() of a shared package, in `auto` and `cdn-build` mode, gets a
// CommonJS view of the CDN build that an import of the same package and subpath gets. So the
// bundle holds one instance of the package. Any other require() gets published files.
//
// The request ledger is strict: each served route must be requested exactly once, and a request
// for anything else fails the test. So a test that serves no `package.json` and no published
// file of a package proves that its require() did not load published files.
const serve = useCdnHttp();

type Route = ReturnType<typeof cdnBody>;

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];
// The CDNs whose `auto` mode gives an import a build in a browser build.
const viewCdns = [jsdelivr, esmSh];

/** The module IDs of the CDN builds that the bundle holds a CommonJS view of, sorted. */
function commonJsViewIds(result: Pick<BuildResult, "metafile">): string[] {
  const prefix = `${SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE}:`;
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith(prefix))
    .map((input) => input.slice(prefix.length))
    .sort();
}

/** The path of the build file that an esm.sh package URL re-exports, such as `/react@19.1.0/es2022/jsx-runtime.mjs`. */
function esmShBuildFilePath(id: string): string {
  const [, packageId = id, subpath = ""] = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/u.exec(id) ?? [];
  const packageName = packageId.slice(0, packageId.lastIndexOf("@"));
  const file = subpath ? subpath.slice(1) : (packageName.split("/").at(-1) ?? packageName);
  return `/${packageId}/es2022/${file}.mjs`;
}

/**
 * The routes of the CDN build of `id`, in the form that the CDN serves. jsDelivr serves one
 * module at `/+esm`. esm.sh serves a stub at the package URL that re-exports a build file, with
 * a line for the default export only when the build has one. `id` is `name@version` plus an
 * optional subpath.
 */
function cdnBuildRoutes(
  cdn: SyntheticCdn,
  id: string,
  body: string,
  { hasDefault = true }: { hasDefault?: boolean } = {},
): Route[] {
  if (cdn !== esmSh) return [cdnBody(cdn.buildUrl(id), body)];
  const file = esmShBuildFilePath(id);
  const stub = [
    `/* esm.sh - ${id} */`,
    `export * from "${file}";`,
    ...(hasDefault ? [`export { default } from "${file}";`] : []),
  ].join("\n");
  return [cdnBody(cdn.buildUrl(id), stub), cdnBody(cdn.base + file, body)];
}

/** The module IDs that the build of `id` puts into the bundle: the build, and on esm.sh its build file. */
function cdnBuildIds(cdn: SyntheticCdn, id: string): string[] {
  return cdn === esmSh ? [cdn.buildUrl(id), cdn.base + esmShBuildFilePath(id)] : [cdn.buildUrl(id)];
}

// The shared package has state, as React has for hooks. Its build has the shape of the real
// builds of react@19.1.0 on both CDNs: `module.exports` is the default export, and each of its
// properties is a named export too.
const sharedBuildBody = `
  var shared = { state: { count: 0 } };
  var state = shared.state;
  export { shared as default, state };
`;
// A second copy, as published files, has a state of its own.
const sharedPublishedBody = "exports.state = { count: 0 };";
// The published library adds to the state of the package that it requires.
const libraryBody = 'require("shared").state.count += 42;';

/**
 * A graph in which each request for the shared package has a fixed place. The app imports the
 * build of "reader". That build names the build of "shared" and then "lib" by URL. "lib" is
 * loaded as published files, and its file requires "shared". A file resolves its imports in
 * source order, and "lib" is loaded after that, so the require() is the last request.
 */
const readerSource = 'import { state } from "reader@1.0.0"; export const actual = state.count;';
const readerOptions = (cdn: SyntheticCdn): Options => ({
  ...cdn.options,
  packages: { lib: { mode: "published" } },
});
function readerRoutes(cdn: SyntheticCdn): Route[] {
  return [
    cdnBody(
      cdn.buildUrl("reader@1.0.0"),
      `export { state } from ${JSON.stringify(cdn.buildImport("shared@2.0.0"))};
       import ${JSON.stringify(cdn.buildImport("lib@1.0.0"))};`,
    ),
    ...cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody),
  ];
}
function libraryRoutes(cdn: SyntheticCdn, fields: Record<string, unknown>, body = libraryBody) {
  return syntheticPackage(cdn, "published", "lib@1.0.0", body, { fields });
}
const regularDependency = { dependencies: { shared: "^2.0.0" } };
const peerDependency = { peerDependencies: { shared: "^2.0.0" } };

/** The modules of the reader graph when the bundle holds the shared package one time, as its build. */
function oneSharedBuildIds(cdn: SyntheticCdn): string[] {
  return [
    cdn.buildUrl("reader@1.0.0"),
    ...cdnBuildIds(cdn, "shared@2.0.0"),
    cdn.fileUrl("lib@1.0.0/index.js"),
  ].sort();
}

const twoModesOfSharedText = (cause: string) =>
  `Two modes of one package are in the bundle: shared@2.0.0 as a CDN build, which reader@1.0.0 imports, and as published files, which lib@1.0.0 requires. ${cause}, so the bundle contains the package twice. To load the published files everywhere, add packages: { "shared": { mode: "published" } } to the plugin options.`;
const notSharedCause = "A require() of a package that is not shared loads published files";
const twoModulesCause = "The CDN build and the published files are two modules";

let projectDirectory = "";
beforeAll(async () => {
  projectDirectory = await mkdtemp(join(tmpdir(), "cdn-imports-commonjs-view-"));
  await writeFile(
    join(projectDirectory, "package.json"),
    JSON.stringify({ name: "app", dependencies: { shared: "^2.0.0" } }),
  );
});
afterAll(async () => {
  await rm(projectDirectory, { recursive: true, force: true });
});

describe.each(viewCdns)("a require() of a shared package on $label", (cdn) => {
  // `buildCdnCase` fails on any build warning. So each test that uses it also proves that the
  // report of two modes is silent where the view applies.
  describe("each way to be shared", () => {
    it("a file of the user imports the package", async () => {
      // "lib" declares a regular dependency. Only the app's own import makes the package shared.
      serve([
        ...cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody),
        ...libraryRoutes(cdn, regularDependency),
      ]);
      const result = await buildCdnCase(
        `import { state } from "shared@2.0.0";
         import "lib@1.0.0";
         export const actual = state.count;`,
        readerOptions(cdn),
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      expect(cdnModuleIds(result)).toEqual(
        [...cdnBuildIds(cdn, "shared@2.0.0"), cdn.fileUrl("lib@1.0.0/index.js")].sort(),
      );
    });

    it("the requiring package declares it as a peer dependency, with no other hint", async () => {
      // The React case: the published files of react-dom require their peer. The app imports
      // neither package by name, has no pin, and has no `package.json`.
      serve([...readerRoutes(cdn), ...libraryRoutes(cdn, peerDependency)]);
      const result = await buildCdnCase(readerSource, readerOptions(cdn));
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      expect(cdnModuleIds(result)).toEqual(oneSharedBuildIds(cdn));
    });

    it("the project's package.json declares it", async () => {
      serve([...readerRoutes(cdn), ...libraryRoutes(cdn, regularDependency)]);
      const result = await buildCdnCase(readerSource, {
        ...readerOptions(cdn),
        packageJson: join(projectDirectory, "package.json"),
      });
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      expect(cdnModuleIds(result)).toEqual(oneSharedBuildIds(cdn));
    });

    it("the versions option pins it", async () => {
      serve([...readerRoutes(cdn), ...libraryRoutes(cdn, regularDependency)]);
      const result = await buildCdnCase(readerSource, {
        ...readerOptions(cdn),
        versions: { shared: "2.0.0" },
      });
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      expect(cdnModuleIds(result)).toEqual(oneSharedBuildIds(cdn));
    });

    it("a file of the user requires it, which makes it shared like an import", async () => {
      serve(cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody));
      const result = await buildCdnCase(
        `import { state } from "shared@2.0.0";
         require("shared@2.0.0").state.count += 42;
         export const actual = state.count;`,
        cdn.options,
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
    });
  });

  describe("where the view does not apply", () => {
    // The same graph, with nothing that makes the package shared.
    const notSharedRoutes = () => [
      ...readerRoutes(cdn),
      ...libraryRoutes(cdn, regularDependency),
      // The range of the library shares the version that the build already has, so its
      // `package.json` is requested by that exact version.
      ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody),
    ];

    it("a package that is not shared keeps published files, and the build reports the two modes", async () => {
      serve(notSharedRoutes());
      const result = await buildCdnCaseWithWarnings(readerSource, readerOptions(cdn));
      // Two copies, each with its own state.
      expect(readBuildValue(result)).toBe(0);
      expect(commonJsViewIds(result)).toEqual([]);
      expect(cdnModuleIds(result)).toEqual(
        [...oneSharedBuildIds(cdn), cdn.fileUrl("shared@2.0.0/index.js")].sort(),
      );
      expect(readWarningTexts(result)).toEqual([twoModesOfSharedText(notSharedCause)]);
    });

    it("a package that only published files require keeps published files, with no report", async () => {
      // No build of the package is in the bundle, so published files are its one copy.
      serve([
        ...libraryRoutes(
          cdn,
          regularDependency,
          'module.exports = require("shared").state.count + 42;',
        ),
        syntheticManifest(cdn, "shared", "^2.0.0", "2.0.0"),
        ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody, {
          manifest: false,
        }),
      ]);
      const result = await buildCdnCase(
        'import value from "lib@1.0.0"; export const actual = value;',
        readerOptions(cdn),
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([]);
      expect(cdnModuleIds(result)).toEqual(
        [cdn.fileUrl("lib@1.0.0/index.js"), cdn.fileUrl("shared@2.0.0/index.js")].sort(),
      );
    });

    it('mode: "published" for the package gives every request published files', async () => {
      // The peer declaration makes the package shared. Its mode still decides: the build of
      // "reader" and the require() of "lib" get the same published file.
      serve([
        cdnBody(
          cdn.buildUrl("reader@1.0.0"),
          `export { state } from ${JSON.stringify(cdn.buildImport("shared@2.0.0"))};
           import ${JSON.stringify(cdn.buildImport("lib@1.0.0"))};`,
        ),
        ...libraryRoutes(cdn, peerDependency),
        ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody),
      ]);
      const result = await buildCdnCase(readerSource, {
        ...cdn.options,
        packages: { lib: { mode: "published" }, shared: { mode: "published" } },
      });
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([]);
      expect(cdnModuleIds(result)).toEqual(
        [
          cdn.buildUrl("reader@1.0.0"),
          cdn.fileUrl("lib@1.0.0/index.js"),
          cdn.fileUrl("shared@2.0.0/index.js"),
        ].sort(),
      );
    });

    it('the resolvePackage hook wins: mode "published" for the require() gives it published files', async () => {
      serve([
        ...readerRoutes(cdn),
        ...libraryRoutes(cdn, peerDependency),
        ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody),
      ]);
      const result = await buildCdnCaseWithWarnings(readerSource, {
        ...readerOptions(cdn),
        resolvePackage: ({ name, kind }) =>
          name === "shared" && kind === "require-call" ? { mode: "published" } : undefined,
      });
      expect(readBuildValue(result)).toBe(0);
      expect(commonJsViewIds(result)).toEqual([]);
      // The package is shared, so the report does not say that it is not.
      expect(readWarningTexts(result)).toEqual([twoModesOfSharedText(twoModulesCause)]);
    });

    it("a Node build in auto mode gives the import published files, so the require() gets them too", async () => {
      serve(syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody));
      const result = await buildCdnCase(
        `import { state } from "shared@2.0.0";
         require("shared@2.0.0").state.count += 42;
         export const actual = state.count;`,
        cdn.options,
        { platform: "node" },
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([]);
      expect(cdnModuleIds(result)).toEqual([cdn.fileUrl("shared@2.0.0/index.js")]);
    });

    it("a path that is not JavaScript keeps its published file", async () => {
      // The pin makes the package shared. A JSON file holds no state, so its require() loads
      // the file that the author published.
      serve([
        syntheticManifest(cdn, "shared", "2.0.0", "2.0.0"),
        cdnBody(cdn.fileUrl("shared@2.0.0/data.json"), '{ "count": 42 }'),
      ]);
      const result = await buildCdnCase(
        'export const actual = require("shared/data.json").count;',
        { ...cdn.options, versions: { shared: "2.0.0" } },
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([]);
    });

    it("the report is written when the package became shared after its require() was resolved", async () => {
      // "lib" requires "shared" and then "late". Only the `package.json` of "late" declares the
      // peer dependency, and the plugin reads it after the first require() got published files.
      // The require() in "late" gets the view. This is the one outcome that depends on order.
      serve([
        ...readerRoutes(cdn),
        ...libraryRoutes(
          cdn,
          { dependencies: { shared: "^2.0.0", late: "1.0.0" } },
          'require("shared").state.count += 1; require("late");',
        ),
        ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody),
        ...syntheticPackage(
          cdn,
          "published",
          "late@1.0.0",
          'require("shared").state.count += 42;',
          { fields: peerDependency },
        ),
      ]);
      const result = await buildCdnCaseWithWarnings(readerSource, readerOptions(cdn));
      // The build got the 42 of "late", and the published copy got the 1 of "lib".
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      // The report was written at the first require(), when the package was not shared yet.
      expect(readWarningTexts(result)).toEqual([twoModesOfSharedText(notSharedCause)]);
    });
  });

  it("gives a subpath the view of the build of that subpath", async () => {
    // As react-dom's published files call require("react/jsx-runtime").
    serve([
      ...cdnBuildRoutes(cdn, "shared@2.0.0/jsx-runtime", sharedBuildBody),
      ...libraryRoutes(cdn, peerDependency, 'require("shared/jsx-runtime").state.count += 42;'),
    ]);
    const result = await buildCdnCase(
      `import { state } from "shared@2.0.0/jsx-runtime";
       import "lib@1.0.0";
       export const actual = state.count;`,
      readerOptions(cdn),
    );
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0/jsx-runtime")]);
  });

  it("resolves require.resolve() of a shared package to the view, and requests no published file", async () => {
    // esbuild resolves require.resolve() only for CommonJS output. It bundles nothing for the
    // call, and warns that the path is not external. Published files would have cost a
    // `package.json` request, which the ledger forbids.
    serve(cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody));
    const result = await buildCdnCaseWithWarnings(
      `import { state } from "shared@2.0.0";
       export const actual = [state.count, typeof (() => require.resolve("shared@2.0.0"))];`,
      cdn.options,
      { format: "cjs" },
    );
    expect(readWarningTexts(result)).toEqual([
      '"shared@2.0.0" should be marked as external for use with "require.resolve"',
    ]);
    expect(commonJsViewIds(result)).toEqual([]);
    expect(cdnModuleIds(result)).toEqual(cdnBuildIds(cdn, "shared@2.0.0").sort());
  });

  it("holds one module for the build, whoever asks", async () => {
    // The app imports and requires the package. Two published libraries require it, one as a
    // peer and one as a regular dependency. All four read one state.
    serve([
      ...cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody),
      ...libraryRoutes(cdn, peerDependency, 'require("shared").state.count += 20;'),
      ...syntheticPackage(cdn, "published", "other@1.0.0", 'require("shared").state.count += 20;', {
        fields: regularDependency,
      }),
    ]);
    const result = await buildCdnCase(
      `import { state } from "shared@2.0.0";
       import "lib@1.0.0";
       import "other@1.0.0";
       require("shared@2.0.0").state.count += 2;
       export const actual = state.count;`,
      {
        ...cdn.options,
        packages: { lib: { mode: "published" }, other: { mode: "published" } },
      },
    );
    expect(readBuildValue(result)).toBe(42);
    const inputs = Object.keys(result.metafile?.inputs ?? {});
    expect(inputs.filter((input) => input.includes("shared@2.0.0")).sort()).toEqual(
      [
        ...cdnBuildIds(cdn, "shared@2.0.0").map((id) => `cdn-imports:${id}`),
        `${SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE}:${cdn.buildUrl("shared@2.0.0")}`,
      ].sort(),
    );
  });

  it("uses the version that the build already has for the range of the requiring package", async () => {
    // The app gets 2.3.0 for `latest`. The library's range shares it: one request for a
    // version, and one build.
    serve([
      syntheticManifest(cdn, "shared", "latest", "2.3.0"),
      ...cdnBuildRoutes(cdn, "shared@2.3.0", sharedBuildBody),
      ...libraryRoutes(cdn, peerDependency),
    ]);
    const result = await buildCdnCase(
      `import { state } from "shared";
       import "lib@1.0.0";
       export const actual = state.count;`,
      readerOptions(cdn),
    );
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.3.0")]);
  });

  describe("after published files replaced a CDN build that failed", () => {
    const failedBuild = (id: string): Route => ({
      url: cdn.buildUrl(id),
      response: () =>
        new HttpResponse("could not resolve build entry", {
          status: 404,
          headers: { "content-type": "text/plain" },
        }),
    });

    it("the published replacement requires its peer, and gets the view of the peer's build", async () => {
      serve([
        ...cdnBuildRoutes(cdn, "shared@2.0.0", sharedBuildBody),
        failedBuild("lib@1.0.0"),
        ...libraryRoutes(cdn, peerDependency),
      ]);
      const result = await buildCdnCaseWithWarnings(
        `import { state } from "shared@2.0.0";
         import "lib@1.0.0";
         export const actual = state.count;`,
        cdn.options,
      );
      expect(readBuildValue(result)).toBe(42);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      // One warning for the replacement, and no report of two modes.
      expect(readWarningTexts(result)).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
      ]);
    });

    it("the view of a build that failed hands on the published files, when the view asks for the build first", async () => {
      // Only the require() asks for the build, so the view creates its module. The `auto` mode
      // chose the build, and the published entry of an import replaces it.
      serve([
        failedBuild("shared@2.0.0"),
        ...syntheticPackage(
          cdn,
          "published",
          "shared@2.0.0",
          "module.exports = function answer() { return 42; };",
        ),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'const shared = require("shared@2.0.0"); export const actual = [typeof shared, shared()];',
        cdn.options,
      );
      expect(readBuildValue(result)).toEqual(["function", 42]);
      expect(cdnModuleIds(result)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      expect(readWarningTexts(result)).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
      ]);
    });
  });

  it("builds the view again in each build of one esbuild context", async () => {
    const watch = await context({
      stdin: { contents: readerSource },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      metafile: true,
      write: false,
      // The cache is off: this test checks that a rebuild starts from no state of the build before,
      // and its request ledger proves it with a request for every file.
      plugins: [CDNImports({ ...readerOptions(cdn), cache: false })],
    });
    try {
      for (const build of ["first", "second"]) {
        serve([...readerRoutes(cdn), ...libraryRoutes(cdn, peerDependency)]);
        const result = await watch.rebuild();
        expect(readBuildValue(result), `${build} build`).toBe(42);
        expect(readWarningTexts(result), `${build} build`).toEqual([]);
        expect(commonJsViewIds(result), `${build} build`).toEqual([cdn.buildUrl("shared@2.0.0")]);
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
  });

  it("decides each build anew: a package that is shared in one build is not shared in the next", async () => {
    // The first build reads the peer declaration. The second build gets a `package.json` with
    // a regular dependency, so the state of the first build must not make the package shared.
    const watch = await context({
      stdin: { contents: readerSource },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      metafile: true,
      write: false,
      // The cache is off: this test checks that a rebuild starts from no state of the build before,
      // and its request ledger proves it with a request for every file.
      plugins: [CDNImports({ ...readerOptions(cdn), cache: false })],
    });
    try {
      serve([...readerRoutes(cdn), ...libraryRoutes(cdn, peerDependency)]);
      const first = await watch.rebuild();
      expect(commonJsViewIds(first)).toEqual([cdn.buildUrl("shared@2.0.0")]);
      serve.verify();

      serve([
        ...readerRoutes(cdn),
        ...libraryRoutes(cdn, regularDependency),
        ...syntheticPackage(cdn, "published", "shared@2.0.0", sharedPublishedBody),
      ]);
      const second = await watch.rebuild();
      expect(commonJsViewIds(second)).toEqual([]);
      expect(readWarningTexts(second)).toEqual([twoModesOfSharedText(notSharedCause)]);
    } finally {
      await watch.dispose();
    }
  });
});

describe("a require() where the mode asks for a build", () => {
  it('gets the view of an esm.unpkg.com build with mode: "cdn-build"', async () => {
    // UNPKG's `auto` mode gives an import published files, so only a requested build has a view.
    serve([
      cdnBody(
        unpkg.buildUrl("reader@1.0.0"),
        `export { state } from ${JSON.stringify(unpkg.buildImport("shared@2.0.0"))};
         import ${JSON.stringify(unpkg.buildImport("lib@1.0.0"))};`,
      ),
      cdnBody(unpkg.buildUrl("shared@2.0.0"), sharedBuildBody),
      ...libraryRoutes(unpkg, peerDependency),
    ]);
    const result = await buildCdnCase(readerSource, {
      ...unpkg.options,
      mode: "cdn-build",
      packages: { lib: { mode: "published" } },
    });
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([unpkg.buildUrl("shared@2.0.0")]);
  });

  it("keeps UNPKG's published files in auto mode, where an import gets them too", async () => {
    serve([
      ...syntheticPackage(unpkg, "published", "shared@2.0.0", sharedPublishedBody),
      ...libraryRoutes(unpkg, peerDependency),
    ]);
    const result = await buildCdnCase(
      `import { state } from "shared@2.0.0";
       import "lib@1.0.0";
       export const actual = state.count;`,
      unpkg.options,
    );
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([]);
  });

  it('gets the view of the Node build of esm.sh in a Node build with mode: "cdn-build"', async () => {
    const buildUrl = "https://esm.sh/shared@2.0.0?target=node";
    serve([cdnBody(buildUrl, sharedBuildBody)]);
    const result = await buildCdnCase(
      `import { state } from "shared@2.0.0";
       require("shared@2.0.0").state.count += 42;
       export const actual = state.count;`,
      { cdn: "esm", mode: "cdn-build" },
      { platform: "node" },
    );
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([buildUrl]);
  });

  it("gets the view of the build that the resolvePackage hook asks for, with its CDN and build settings", async () => {
    // The hook's answer for the require() is the plan of an import with the same answer.
    const buildUrl = "https://esm.sh/shared@2.0.0?target=es2020";
    serve([cdnBody(buildUrl, sharedBuildBody)]);
    const result = await buildCdnCase(
      'export const actual = require("shared@2.0.0").state.count + 42;',
      {
        cdn: "jsdelivr",
        mode: "published",
        resolvePackage: () => ({ cdn: "esm", mode: "cdn-build", build: { target: "es2020" } }),
      },
    );
    expect(readBuildValue(result)).toBe(42);
    expect(commonJsViewIds(result)).toEqual([buildUrl]);
  });
});

/**
 * The export shapes of real CDN builds, read on 2026-12-03 from `https://cdn.jsdelivr.net/npm/<id>/+esm`
 * and `https://esm.sh/<id>?target=es2022` (the stub, and the build file that it re-exports).
 * Each body below has the export statement of the real build, and a small model of its code.
 *
 * | Package                       | jsDelivr `/+esm`                              | esm.sh                                           |
 * | ----------------------------- | --------------------------------------------- | ------------------------------------------------ |
 * | react@19.1.0                  | default object, and each property by name     | the same                                         |
 * | scheduler@0.26.0              | default object, and each property by name     | the same                                         |
 * | react@19.1.0/jsx-runtime      | default object, and each property by name     | the same                                         |
 * | prop-types@15.8.1             | default object only                           | default object, and each property by name        |
 * | classnames@2.5.1              | default function only                         | default function only                            |
 * | minimist@1.2.8                | default function only                         | default function only                            |
 * | uuid@11.1.0                   | named exports only                            | named exports only, and a stub without `default` |
 * | nanoid@5.1.5                  | named exports only                            | named exports only, and a stub without `default` |
 * | clsx@2.1.1 (ES module)        | `clsx` and `default`, one function            | the same                                         |
 * | preact@10.26.9/compat         | default object, names, and `export *` of hooks | the same                                        |
 * | cookie@1.0.2 (TypeScript)     | `__esModule`, names, default = `exports`      | the same                                         |
 * | is-hotkey@0.2.0 (Babel)       | `__esModule`, names, default = `exports`      | `__esModule`, names, default = `exports.default` |
 *
 * No build that was read has a default that is a primitive, so that body is written by hand.
 */
interface BuildShape {
  shape: string;
  body: string;
  /** Whether the esm.sh stub re-exports a default. */
  hasDefault?: boolean;
  /** An expression over `pkg`, the value of require(), and `build`, the namespace that an import gets. */
  read: string;
  expected: unknown;
}

const buildShapes: BuildShape[] = [
  {
    shape:
      "a default object with each property as a named export (react, scheduler, react/jsx-runtime)",
    body: `var main = { useState: function (value) { return [value]; }, version: "19.1.0" };
           var useState = main.useState, version = main.version;
           export { main as default, useState, version };`,
    // The view is `module.exports` itself: no `default`, and no `__esModule`, as in Node.
    read: "[pkg === build.default, typeof pkg.useState, pkg.version, pkg.__esModule, pkg.default]",
    expected: [true, "function", "19.1.0", undefined, undefined],
  },
  {
    shape: "a default function and no other export (classnames, minimist)",
    body: `function minimist(args) { return { _: args }; }
           export { minimist as default };`,
    read: '[pkg === build.default, typeof pkg, pkg(["a"])._[0], pkg.__esModule]',
    expected: [true, "function", "a", undefined],
  },
  {
    shape: "a default object and no other export (prop-types on jsDelivr)",
    body: `var PropTypes = { string: "string", checkPropTypes: function () { return "checked"; } };
           export { PropTypes as default };`,
    read: "[pkg === build.default, pkg.string, pkg.checkPropTypes()]",
    expected: [true, "string", "checked"],
  },
  {
    shape: "named exports only (uuid, nanoid)",
    hasDefault: false,
    body: `function v4() { return "uuid"; }
           var NIL = "0000";
           export { NIL, v4 };`,
    // The view is the namespace, and `__esModule` is true on it.
    read: "[pkg.__esModule, pkg.v4(), pkg.NIL, pkg.default, Object.keys(pkg).sort()]",
    expected: [true, "uuid", "0000", undefined, ["NIL", "v4"]],
  },
  {
    shape: "a default that is a primitive, beside a named export",
    body: 'var version = "1.2.3", major = 1; export { version as default, major };',
    read: "[pkg.__esModule, pkg.default, pkg.major, typeof pkg]",
    expected: [true, "1.2.3", 1, "object"],
  },
  {
    shape: "a default that is a primitive and no other export",
    body: "export default 42;",
    read: "[pkg.__esModule, pkg.default, Object.keys(pkg)]",
    expected: [true, 42, ["default"]],
  },
  {
    shape: "a default function beside a named export that it does not have (clsx)",
    body: `function clsx() { return Array.prototype.join.call(arguments, " "); }
           export { clsx, clsx as default };`,
    // The view is the function with the names of the build readable on it.
    read: `[typeof pkg, pkg("a", "b"), pkg.clsx("c"), pkg.default === build.default,
            pkg.__esModule, "clsx" in pkg, Object.keys(pkg).sort(), pkg === build.default]`,
    expected: ["function", "a b", "c", true, true, true, ["clsx", "default"], false],
  },
  {
    shape: "a default object beside named exports that it does not all have (preact/compat)",
    body: `function useState(value) { return [value]; }
           function useErrorBoundary() { return "boundary"; }
           var compat = { useState: useState, version: "10.26.9" };
           export { compat as default, useState, useErrorBoundary };`,
    read: `[pkg.useState === build.useState, pkg.useErrorBoundary(), pkg.version,
            pkg.default === build.default, pkg.__esModule, Object.keys(pkg).sort(),
            Object.keys({ ...pkg }).sort(), "useErrorBoundary" in pkg, "missing" in pkg]`,
    expected: [
      true,
      "boundary",
      "10.26.9",
      true,
      true,
      ["default", "useErrorBoundary", "useState", "version"],
      ["default", "useErrorBoundary", "useState", "version"],
      true,
      false,
    ],
  },
  {
    shape:
      "__esModule and names beside a default that is the exports object (cookie; is-hotkey on jsDelivr)",
    body: `var exported = {};
           Object.defineProperty(exported, "__esModule", { value: true });
           function isHotkey(key) { return key === "mod+s"; }
           exported.default = isHotkey;
           exported.isHotkey = isHotkey;
           var __esModule = exported.__esModule, named = exported.isHotkey;
           export { __esModule, exported as default, named as isHotkey };`,
    // The view is the exports object of the CommonJS file, with its own `default`.
    read: '[pkg === build.default, pkg.__esModule, pkg.default("mod+s"), pkg.isHotkey === pkg.default]',
    expected: [true, true, true, true],
  },
  {
    shape:
      "__esModule and names beside a default that is exports.default, a function (is-hotkey on esm.sh)",
    body: `var exported = {};
           Object.defineProperty(exported, "__esModule", { value: true });
           function isHotkey(key) { return key === "mod+s"; }
           exported.default = isHotkey;
           exported.isHotkey = isHotkey;
           var { __esModule, isHotkey: named } = exported, main = exported.default ?? exported;
           export { __esModule, main as default, named as isHotkey };`,
    read: `[typeof pkg, pkg.__esModule, pkg.default === build.default, pkg.default("mod+s"),
            pkg.isHotkey("mod+s"), pkg("mod+s")]`,
    expected: ["function", true, true, true, true, true],
  },
  {
    shape: "a frozen default object beside a named export that it does not have",
    body: "var frozen = Object.freeze({ a: 1 }); var b = 2; export { frozen as default, b };",
    // A frozen object cannot list a key that it does not have, so the name is readable only.
    read: '[pkg.a, pkg.b, "b" in pkg, Object.keys(pkg)]',
    expected: [1, 2, false, ["a"]],
  },
];

describe.each(buildShapes)(
  "the view of a build with $shape",
  ({ body, hasDefault, read, expected }) => {
    it.each(viewCdns)("gives a require() the CommonJS value on $label", async (cdn) => {
      serve(cdnBuildRoutes(cdn, "pkg@1.0.0", body, { hasDefault }));
      const result = await buildCdnCase(
        `import * as build from "pkg@1.0.0";
       const pkg = require("pkg@1.0.0");
       export const actual = ${read};`,
        cdn.options,
      );
      expect(readBuildValue(result)).toEqual(expected);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("pkg@1.0.0")]);
    });
  },
);

describe("the view of a build whose default has the names of its exports", () => {
  it("is the default itself, so a write of the requiring code reaches every importer", async () => {
    serve(
      cdnBuildRoutes(
        jsdelivr,
        "pkg@1.0.0",
        "var main = { value: 1 }; var value = main.value; export { main as default, value };",
      ),
    );
    const result = await buildCdnCase(
      `import main from "pkg@1.0.0";
       require("pkg@1.0.0").patched = 42;
       export const actual = main.patched;`,
      jsdelivr.options,
    );
    expect(readBuildValue(result)).toBe(42);
  });

  it("prefers a property of the default over the named export, and writes through to the default", async () => {
    serve(
      cdnBuildRoutes(
        jsdelivr,
        "pkg@1.0.0",
        `var main = { kind: "of the default" };
         var kind = "of the build", extra = "of the build";
         export { main as default, kind, extra };`,
      ),
    );
    const result = await buildCdnCase(
      `import main from "pkg@1.0.0";
       const pkg = require("pkg@1.0.0");
       pkg.added = 42;
       export const actual = [pkg.kind, pkg.extra, main.added, pkg.added];`,
      jsdelivr.options,
    );
    expect(readBuildValue(result)).toEqual(["of the default", "of the build", 42, 42]);
  });
});

// The helpers below are the ones that Babel 7 and TypeScript 5 write into a CommonJS file.
const babelHelpers = `
  function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e }; }
  function _interopRequireWildcard(e, t) { if ("function" == typeof WeakMap) var r = new WeakMap(), n = new WeakMap(); return (_interopRequireWildcard = function (e, t) { if (!t && e && e.__esModule) return e; var o, i, f = { __proto__: null, default: e }; if (null === e || "object" != typeof e && "function" != typeof e) return f; if (o = t ? n : r) { if (o.has(e)) return o.get(e); o.set(e, f); } for (const t in e) "default" !== t && {}.hasOwnProperty.call(e, t) && ((i = (o = Object.defineProperty) && Object.getOwnPropertyDescriptor(e, t)) && (i.get || i.set) ? o(f, t, i) : f[t] = e[t]); return f; })(e, t); }
`;
const typeScriptHelpers = `
  var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
      if (k2 === undefined) k2 = k;
      var desc = Object.getOwnPropertyDescriptor(m, k);
      if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
        desc = { enumerable: true, get: function() { return m[k]; } };
      }
      Object.defineProperty(o, k2, desc);
  }) : (function(o, m, k, k2) {
      if (k2 === undefined) k2 = k;
      o[k2] = m[k];
  }));
  var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
      Object.defineProperty(o, "default", { enumerable: true, value: v });
  }) : function(o, v) {
      o["default"] = v;
  });
  var __importStar = (this && this.__importStar) || (function () {
      var ownKeys = function(o) {
          ownKeys = Object.getOwnPropertyNames || function (o) {
              var ar = [];
              for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
              return ar;
          };
          return ownKeys(o);
      };
      return function (mod) {
          if (mod && mod.__esModule) return mod;
          var result = {};
          if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
          __setModuleDefault(result, mod);
          return result;
      };
  })();
  var __importDefault = (this && this.__importDefault) || function (mod) {
      return (mod && mod.__esModule) ? mod : { "default": mod };
  };
  var __exportStar = (this && this.__exportStar) || function(m, exports) {
      for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
  };
`;

interface CompiledConsumerCase {
  shape: string;
  body: string;
  hasDefault?: boolean;
  /**
   * An expression over what compiled code holds after its imports: `babelDefault`, `babelStar`,
   * `tsDefault`, `tsStar`, and `tsExportStar`, each made from require("pkg") by the helper of
   * that name. `build` is the namespace that an import in the app gets.
   */
  read: string;
  expected: unknown;
}

const compiledConsumerCases: CompiledConsumerCase[] = [
  {
    // `import React from "react"`, `import * as React from "react"`, `export * from "react"`.
    shape: "a default object with each property as a named export (react)",
    body: buildShapes[0]?.body ?? "",
    read: `[babelDefault.default === build.default, babelDefault.default.version,
            babelStar.version, babelStar.default === build.default,
            tsDefault.default === build.default,
            tsStar.version, typeof tsStar.useState, tsStar.default === build.default,
            Object.keys(tsExportStar).sort()]`,
    expected: [
      true,
      "19.1.0",
      "19.1.0",
      true,
      true,
      "19.1.0",
      "function",
      true,
      ["useState", "version"],
    ],
  },
  {
    // `import minimist from "minimist"`.
    shape: "a default function and no other export (minimist)",
    body: buildShapes[1]?.body ?? "",
    read: `[babelDefault.default(["a"])._[0], babelStar.default === build.default,
            tsDefault.default(["b"])._[0], tsStar.default(["c"])._[0]]`,
    expected: ["a", true, "b", "c"],
  },
  {
    // `import { v4 } from "uuid"`, `import * as uuid from "uuid"`, `export * from "uuid"`.
    shape: "named exports only (uuid)",
    hasDefault: false,
    body: buildShapes[3]?.body ?? "",
    read: `[babelDefault.v4(), babelDefault.default, babelStar.v4(), tsDefault.NIL, tsStar.v4(),
            Object.keys(tsExportStar).sort()]`,
    expected: ["uuid", undefined, "uuid", "0000", "uuid", ["NIL", "v4"]],
  },
  {
    // `import clsx, { clsx as named } from "clsx"`, `export * from "clsx"`.
    shape: "a default function beside a named export that it does not have (clsx)",
    body: buildShapes[6]?.body ?? "",
    read: `[babelDefault.default("a", "b"), babelDefault.clsx("c"), babelStar.clsx("d"),
            tsDefault.default("e"), tsStar.clsx("f"), tsStar.default("g"),
            Object.keys(tsExportStar).sort()]`,
    expected: ["a b", "c", "d", "e", "f", "g", ["clsx"]],
  },
  {
    // `import isHotkey, { isHotkey as named } from "is-hotkey"`.
    shape: "__esModule and names beside a default that is exports.default (is-hotkey on esm.sh)",
    body: buildShapes[9]?.body ?? "",
    read: `[babelDefault.default("mod+s"), babelDefault.isHotkey("mod+s"), babelStar.isHotkey("x"),
            tsDefault.default("mod+s"), tsStar.default("mod+s"), tsStar.isHotkey("x")]`,
    expected: [true, true, false, true, true, false],
  },
  {
    shape:
      "__esModule and names beside a default that is the exports object (is-hotkey on jsDelivr)",
    body: buildShapes[8]?.body ?? "",
    read: `[babelDefault.default("mod+s"), babelDefault.isHotkey("mod+s"), babelStar.isHotkey("x"),
            tsDefault.default("mod+s"), tsStar.default("mod+s"), tsStar.isHotkey("x")]`,
    expected: [true, true, false, true, true, false],
  },
];

describe.each(compiledConsumerCases)(
  "code compiled by Babel and by TypeScript that requires the view of a build with $shape",
  ({ body, hasDefault, read, expected }) => {
    it.each(viewCdns)("reads what its imports name on $label", async (cdn) => {
      // The compiled file is a published file of "consumer", which declares the peer.
      const compiled = `
        "use strict";
        ${babelHelpers}
        ${typeScriptHelpers}
        var babelDefault = _interopRequireDefault(require("pkg"));
        var babelStar = _interopRequireWildcard(require("pkg"));
        var tsDefault = __importDefault(require("pkg"));
        var tsStar = __importStar(require("pkg"));
        var tsExportStar = {};
        __exportStar(require("pkg"), tsExportStar);
        exports.read = function (build) { return ${read}; };
      `;
      serve([
        ...cdnBuildRoutes(cdn, "pkg@1.0.0", body, { hasDefault }),
        ...syntheticPackage(cdn, "published", "consumer@1.0.0", compiled, {
          fields: { peerDependencies: { pkg: "^1.0.0" } },
        }),
      ]);
      const result = await buildCdnCase(
        `import * as build from "pkg@1.0.0";
         import { read } from "consumer@1.0.0";
         export const actual = read(build);`,
        { ...cdn.options, packages: { consumer: { mode: "published" } } },
      );
      expect(readBuildValue(result)).toEqual(expected);
      expect(commonJsViewIds(result)).toEqual([cdn.buildUrl("pkg@1.0.0")]);
    });
  },
);

describe("a build that cannot have a view", () => {
  it("leaves a build with a top-level await to esbuild", async () => {
    // esbuild cannot give a require() a module that is not ready when the call returns. Older
    // versions fail the build; 0.28 builds the module as a lazy async init, and the require()
    // reads its exports before the await ends. The view changes neither. The setting that
    // avoids the view is mode: "published" for the package.
    serve(
      cdnBuildRoutes(
        jsdelivr,
        "pkg@1.0.0",
        "const value = await Promise.resolve(42); export { value };",
      ),
    );
    const outcome = await buildCdnCaseWithWarnings(
      'export const actual = require("pkg@1.0.0").value;',
      jsdelivr.options,
      { format: "esm", target: "es2022" },
    ).then(
      async (result) => (await importEsmText(result.outputFiles?.[0]?.text ?? "")).actual,
      (failure: { errors: { text: string }[] }) => failure.errors.map(({ text }) => text),
    );
    // Either esbuild's error for such a require(), or a value read before the await ends.
    if (Array.isArray(outcome)) {
      expect(outcome).toEqual([expect.stringContaining("contains a top-level await")]);
    } else {
      expect(outcome).toBeUndefined();
    }
  });
});

describe("the module of a view", () => {
  const buildUrl = "https://cdn.jsdelivr.net/npm/react@19.1.0/+esm";

  it("is in its own namespace, with the URL of the build as its path", () => {
    expect(SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE).toBe("cdn-imports-commonjs-view");
  });

  it("imports one module, the build, by the URL that is its own path", () => {
    const source = writeCommonJsViewOfCdnBuild(buildUrl);
    expect(source.match(/require\(/gu)).toHaveLength(1);
    expect(source).toContain(`var build = require(${JSON.stringify(buildUrl)});`);
    expect(source).toContain("module.exports = view;");
  });

  it("has no syntax newer than ES5, so that esbuild can lower it to any target", () => {
    const source = writeCommonJsViewOfCdnBuild(buildUrl);
    expect(source).not.toMatch(/=>|\b(?:const|let|class)\b|`|\.\.\.|\?\?|\?\./u);
  });

  it("hands the data of the require() on to the build, which keeps its published replacement", () => {
    const publishedFallback = {
      cdn: "jsdelivr",
      name: "react",
      version: "19.1.0",
      path: undefined,
      kind: "import-statement",
      importer: { origin: "cdn-module", label: "react-dom@19.1.0" },
    } as const;
    const loaded = loadSharedPackageCommonJsView({
      path: buildUrl,
      namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
      suffix: "",
      pluginData: { publishedFallback },
      with: {},
    });
    expect(loaded.loader).toBe("js");
    expect(loaded.contents).toBe(writeCommonJsViewOfCdnBuild(buildUrl));
    const resolved = resolveCdnBuildOfCommonJsView({
      path: buildUrl,
      importer: buildUrl,
      namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
      resolveDir: "",
      kind: "require-call",
      pluginData: loaded.pluginData,
      with: {},
    });
    expect(resolved).toEqual({
      path: buildUrl,
      namespace: "cdn-imports",
      pluginData: { publishedFallback },
    });
  });
});
