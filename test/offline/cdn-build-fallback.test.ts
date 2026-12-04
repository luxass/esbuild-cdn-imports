import type { BuildFailure, BuildOptions } from "esbuild";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { CdnBuildResponse, CdnProvider } from "../../src/cdn-provider";
import { esmShProvider } from "../../src/esm-sh/esm-sh-provider";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { jsdelivrProvider } from "../../src/jsdelivr/jsdelivr-provider";
import { unpkgProvider } from "../../src/unpkg/unpkg-provider";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import type { SyntheticCdn } from "./synthetic-cdn-packages";
import {
  cdnModuleIds,
  syntheticCdns,
  syntheticLibrary,
  syntheticManifest,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// In `auto` mode the plugin chooses a CDN build where the CDN can make one. When the CDN then
// answers that it could not make the build, the plugin loads the published files of the same
// package request under the module ID of the build, and the build reports one warning.
//
// The request ledger is strict: each served route must be requested exactly once, and a request
// for anything else fails the test. So a test proves by its routes that the failed build is
// requested one time (three times for a 500, which is tried again), and that a mode that keeps
// the failure requests no published file.
const serve = useCdnHttp();

type Route = ReturnType<typeof cdnBody>;

const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];
// The CDNs whose `auto` mode selects a build in a browser build. UNPKG's selects published
// files, so a build of esm.unpkg.com is always a firm choice.
const autoBuildCdns = [esmSh, jsdelivr];

/**
 * The response of a CDN that could not make a build. `fetchFromCdn` tries a 500 three times and
 * reads the body of the last answer only. The first two answers have no body here, because the
 * mocked response of msw never finishes the cancel of a body that the retry throws away.
 */
function failedBuild(url: string, status: number, body: string): Route[] {
  const headers = { "content-type": "text/plain" };
  const answer: Route = { url, response: () => new HttpResponse(body, { status, headers }) };
  if (status !== 500) return [answer];
  const discarded: Route = { url, response: () => new HttpResponse(null, { status, headers }) };
  return [discarded, discarded, answer];
}

/** The stub that jsDelivr serves with status 200 for a build that it could not make. */
function jsdelivrStub(reason: string): string {
  const failure = `Failed to bundle using Rollup v4.62.2 and esbuild v0.28.1: ${reason}.`;
  const advice =
    "If you believe this to be an issue with jsDelivr, and not with the package itself, please open an issue at https://github.com/jsdelivr/jsdelivr";
  return `/**\n * ${failure}\n * ${advice}\n */\n\n throw new Error("${failure.replaceAll('"', '\\"')} ${advice}");`;
}

function fallbackWarning(parts: {
  label: string;
  buildUrl: string;
  reason?: string;
  status: number;
  replacedBy: string;
  name?: string;
}): string {
  const { label, buildUrl, reason, status, replacedBy, name = "pkg" } = parts;
  const why = reason === undefined ? "" : `: ${reason}`;
  return `Published files replaced a CDN build that failed. ${label} could not build ${buildUrl}${why} (HTTP ${status}). The bundle contains ${replacedBy} in its place. Each build makes the failed request again. To request the published files from the start, add packages: { "${name}": { mode: "published" } } to the plugin options.`;
}

const bothFailed = "A CDN build failed, and published files could not replace it.";

async function buildFailureOf(
  source: string,
  plugin: Options,
  options: BuildOptions = {},
): Promise<BuildFailure> {
  try {
    await buildCdnCaseWithWarnings(source, plugin, options);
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

function errorsOf(failure: BuildFailure): string[] {
  return failure.errors.map(({ text }) => text);
}

const appSource = 'export { value as actual } from "pkg@1.0.0";';
const publishedValue = 'export const value = "published";';

describe("each shape of a failed build", () => {
  const stubReason = 'the file imports an unsupported Node.js built-in module "node:child_process"';
  const canvasReason =
    'could not resolve "../build/Release/canvas.node" (imported by node_modules/canvas/lib/bindings.js)';
  const shapes: Array<{
    cdn: SyntheticCdn;
    shape: string;
    status: number;
    body: string;
    reason: string | undefined;
  }> = [
    {
      cdn: jsdelivr,
      shape: "status 200 with a stub that throws",
      status: 200,
      body: jsdelivrStub(stubReason),
      reason: stubReason,
    },
    {
      cdn: jsdelivr,
      shape: "status 500",
      status: 500,
      body: "Failed to bundle pkg@1.0.0 as ESM.",
      reason: "Failed to bundle pkg@1.0.0 as ESM",
    },
    {
      cdn: jsdelivr,
      shape: "status 404",
      status: 404,
      body: "Couldn't find the requested file.",
      reason: "Couldn't find the requested file",
    },
    {
      cdn: jsdelivr,
      shape: "status 403",
      status: 403,
      body: "Package size exceeded the configured limit of 150 MB.",
      reason: "Package size exceeded the configured limit of 150 MB",
    },
    { cdn: esmSh, shape: "status 500", status: 500, body: canvasReason, reason: canvasReason },
    {
      cdn: esmSh,
      shape: "status 404",
      status: 404,
      body: "could not resolve build entry",
      reason: "could not resolve build entry",
    },
    // A CDN that gives no reason: the warning has the status only.
    {
      cdn: esmSh,
      shape: "status 500 with an empty body",
      status: 500,
      body: "",
      reason: undefined,
    },
  ];

  it.each(shapes)(
    "on $cdn.label, $shape gives the published entry and one warning with the reason",
    async ({ cdn, status, body, reason }) => {
      const buildUrl = cdn.buildUrl("pkg@1.0.0");
      const entryUrl = cdn.fileUrl("pkg@1.0.0/esm.js");
      serve([
        ...failedBuild(buildUrl, status, body),
        // An `import` in a browser build reads `module` before `main`.
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0", { main: "./cjs.js", module: "./esm.js" }),
        cdnBody(entryUrl, publishedValue),
      ]);
      const result = await buildCdnCaseWithWarnings(appSource, cdn.options);

      expect(valueOf(result)).toBe("published");
      expect(warningsOf(result)).toEqual([
        fallbackWarning({ label: cdn.label, buildUrl, reason, status, replacedBy: entryUrl }),
      ]);
      // The published file is loaded under the module ID of the build, so it is one module.
      expect(cdnModuleIds(result)).toEqual([buildUrl]);
      expect(result.outputFiles?.[0]?.text).not.toContain("Failed to bundle");
    },
  );

  describe.each(autoBuildCdns)("on $label", (cdn) => {
    it("goes away with the setting that the warning names, and with it the failed request", async () => {
      serve(syntheticPackage(cdn, "published", "pkg@1.0.0", publishedValue));
      const result = await buildCdnCase(appSource, {
        ...cdn.options,
        packages: { pkg: { mode: "published" } },
      });
      expect(valueOf(result)).toBe("published");
      expect(cdnModuleIds(result)).toEqual([cdn.fileUrl("pkg@1.0.0/index.js")]);
    });
  });
});

describe("what each CDN's response says about its build", () => {
  const text = (body: string) => new TextEncoder().encode(body);
  const response = (url: string, status: number, body: string): CdnBuildResponse => ({
    responseUrl: new URL(url),
    status,
    contents: text(body),
  });
  const cases: Array<{
    name: string;
    provider: CdnProvider;
    response: CdnBuildResponse;
    failure: { reason: string | undefined } | undefined;
  }> = [
    {
      name: "jsDelivr: a build that it made",
      provider: jsdelivrProvider,
      response: response(
        "https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm",
        200,
        "/**\n * Bundled by jsDelivr using Rollup v4.62.2 and Terser v5.39.0.\n * Original file: /npm/pkg@1.0.0/index.js\n */\nexport default 1;",
      ),
      failure: undefined,
    },
    {
      name: "jsDelivr: a stub for an internal import that it could not resolve",
      provider: jsdelivrProvider,
      response: response(
        "https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm",
        200,
        jsdelivrStub("failed to resolve an internal import"),
      ),
      failure: { reason: "failed to resolve an internal import" },
    },
    {
      name: "jsDelivr: a published file that does not exist is no failed build",
      provider: jsdelivrProvider,
      response: response(
        "https://cdn.jsdelivr.net/npm/pkg@1.0.0/nope.js",
        404,
        "Couldn't find the requested file /nope.js in pkg.",
      ),
      failure: undefined,
    },
    {
      name: "jsDelivr: a status that names no failed build",
      provider: jsdelivrProvider,
      response: response("https://cdn.jsdelivr.net/npm/pkg@1.0.0/+esm", 503, "Service Unavailable"),
      failure: undefined,
    },
    {
      name: "esm.sh: a build that it made",
      provider: esmShProvider,
      response: response("https://esm.sh/pkg@1.0.0?target=es2022", 200, "export default 1;"),
      failure: undefined,
    },
    {
      name: "esm.sh: a build file that it could not make",
      provider: esmShProvider,
      response: response(
        "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs",
        500,
        "cjsModuleLexer: failed to parse module\nat line 2",
      ),
      // The first line of the body.
      failure: { reason: "cjsModuleLexer: failed to parse module" },
    },
    {
      name: "esm.sh: a published file that does not exist is no failed build",
      provider: esmShProvider,
      response: response("https://esm.sh/pkg@1.0.0/nope.js?raw=true", 404, "not found"),
      failure: undefined,
    },
    {
      name: "esm.sh: an HTML error page gives no reason",
      provider: esmShProvider,
      response: response("https://esm.sh/pkg@1.0.0?target=es2022", 500, "<!DOCTYPE html><html>"),
      failure: { reason: undefined },
    },
    {
      name: "esm.sh: a long reason is cut at 300 characters",
      provider: esmShProvider,
      response: response("https://esm.sh/pkg@1.0.0?target=es2022", 500, "x".repeat(400)),
      failure: { reason: `${"x".repeat(300)}…` },
    },
    {
      name: "esm.unpkg.com: status 500 names no cause",
      provider: unpkgProvider,
      response: response("https://esm.unpkg.com/pkg@1.0.0", 500, "Internal Server Error"),
      failure: { reason: undefined },
    },
    {
      name: "esm.unpkg.com: status 404 names the build input in JSON",
      provider: unpkgProvider,
      response: response(
        "https://esm.unpkg.com/pkg@1.0.0/nope.js",
        404,
        '{"error":{"code":"BUILD_FAILED","message":"Build input not found: /build/pkg@1.0.0/nope.js"}}',
      ),
      failure: { reason: "Build input not found: /build/pkg@1.0.0/nope.js" },
    },
    {
      name: "esm.unpkg.com: a build that it made",
      provider: unpkgProvider,
      response: response("https://esm.unpkg.com/pkg@1.0.0", 200, "export default 1;"),
      failure: undefined,
    },
    {
      name: "unpkg.com: a published file that does not exist is no failed build",
      provider: unpkgProvider,
      response: response("https://unpkg.com/pkg@1.0.0/nope.js", 404, "Not found"),
      failure: undefined,
    },
  ];

  it.each(cases)("$name", ({ provider, response: build, failure }) => {
    expect(provider.readBuildFailure(build)).toEqual(failure);
  });
});

describe('a failed build with mode: "cdn-build" stays what it is', () => {
  const firmChoices: Array<{ name: string; options: Options }> = [
    { name: "the global mode", options: { mode: "cdn-build" } },
    { name: "a packages entry", options: { packages: { pkg: { mode: "cdn-build" } } } },
    { name: "the resolvePackage hook", options: { resolvePackage: () => ({ mode: "cdn-build" }) } },
  ];

  describe.each(autoBuildCdns)("on $label", (cdn) => {
    it.each(firmChoices)(
      "is a load error with $name, and no published file is requested",
      async (choice) => {
        const buildUrl = cdn.buildUrl("pkg@1.0.0");
        serve(failedBuild(buildUrl, 404, "could not resolve build entry"));
        const failure = await buildFailureOf(appSource, { ...cdn.options, ...choice.options });
        expect(errorsOf(failure)).toEqual([`failed to load ${buildUrl}: 404`]);
      },
    );
  });

  it.each(firmChoices)("is jsDelivr's stub with its warning with $name", async (choice) => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    serve([cdnBody(buildUrl, jsdelivrStub("failed to resolve an internal import"))]);
    const result = await buildCdnCaseWithWarnings('import "pkg@1.0.0";', {
      ...jsdelivr.options,
      ...choice.options,
    });
    expect(warningsOf(result)).toEqual([
      `jsDelivr could not build ${buildUrl} as an ES module: failed to resolve an internal import. The bundle contains jsDelivr's error stub. Set mode: "published" for this package in the "packages" option, or use another CDN for it.`,
    ]);
    expect(result.outputFiles?.[0]?.text).toContain("throw new Error(");
  });

  it.each([
    { shape: "status 500", status: 500, body: "Internal Server Error" },
    {
      shape: "status 404",
      status: 404,
      body: '{"error":{"code":"BUILD_FAILED","message":"Build input not found: /build/pkg@1.0.0"}}',
    },
  ])(
    "is a load error on esm.unpkg.com for $shape: its builds are never a choice of the auto mode",
    async ({ status, body }) => {
      const buildUrl = unpkg.buildUrl("pkg@1.0.0");
      serve(failedBuild(buildUrl, status, body));
      const failure = await buildFailureOf(appSource, { ...unpkg.options, mode: "cdn-build" });
      expect(errorsOf(failure)).toEqual([`failed to load ${buildUrl}: ${status}`]);
    },
  );

  it('falls back when the hook returns mode: "auto" over a global mode: "cdn-build"', async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    const entryUrl = jsdelivr.fileUrl("pkg@1.0.0/index.js");
    serve([
      ...failedBuild(buildUrl, 404, "Couldn't find the requested file."),
      ...syntheticPackage(jsdelivr, "published", "pkg@1.0.0", publishedValue),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource, {
      ...jsdelivr.options,
      mode: "cdn-build",
      resolvePackage: () => ({ mode: "auto" }),
    });
    expect(valueOf(result)).toBe("published");
    expect(warningsOf(result)).toEqual([
      fallbackWarning({
        label: "jsDelivr",
        buildUrl,
        reason: "Couldn't find the requested file",
        status: 404,
        replacedBy: entryUrl,
      }),
    ]);
  });
});

describe("a URL that is no package request gets no published files", () => {
  describe.each(autoBuildCdns)("on $label", (cdn) => {
    const buildUrl = cdn.buildUrl("pkg@1.0.0");

    it("is a load error for a build URL that a file of the user imports", async () => {
      serve(failedBuild(buildUrl, 404, "could not resolve build entry"));
      const failure = await buildFailureOf(`import "${buildUrl}";`, cdn.options);
      expect(errorsOf(failure)).toEqual([`failed to load ${buildUrl}: 404`]);
    });

    it("is a load error for a build URL that the resolvePackage hook returns", async () => {
      serve(failedBuild(buildUrl, 404, "could not resolve build entry"));
      const failure = await buildFailureOf('import "pkg";', {
        ...cdn.options,
        resolvePackage: () => ({ url: buildUrl }),
      });
      expect(errorsOf(failure)).toEqual([`failed to load ${buildUrl}: 404`]);
    });
  });

  it("keeps jsDelivr's stub with its warning for a build URL that a file of the user imports", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    serve([cdnBody(buildUrl, jsdelivrStub("failed to resolve an internal import"))]);
    const result = await buildCdnCaseWithWarnings(`import "${buildUrl}";`, jsdelivr.options);
    expect(warningsOf(result)).toEqual([
      expect.stringContaining(`jsDelivr could not build ${buildUrl} as an ES module`),
    ]);
    expect(result.outputFiles?.[0]?.text).toContain("throw new Error(");
  });

  it("is a load error for a build file that an esm.sh build names by path", async () => {
    // The package URL answers, so the request for the package did not fail. Its build file is
    // a path and no package request, so the plugin has no request to resolve again.
    const buildFile = "https://esm.sh/pkg@1.0.0/es2022/pkg.mjs";
    serve([
      cdnBody(esmSh.buildUrl("pkg@1.0.0"), 'export * from "/pkg@1.0.0/es2022/pkg.mjs";'),
      ...failedBuild(buildFile, 404, "could not resolve build entry"),
    ]);
    const failure = await buildFailureOf(appSource, esmSh.options);
    expect(errorsOf(failure)).toEqual([`failed to load ${buildFile}: 404`]);
  });
});

describe("the published files that replace a build", () => {
  describe.each(autoBuildCdns)("on $label", (cdn) => {
    const buildUrl = cdn.buildUrl("pkg@1.0.0");
    const failed = () => failedBuild(buildUrl, 404, "could not resolve build entry");

    it("select the entry that the package exports for an import", async () => {
      serve([
        ...failed(),
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0", {
          exports: { ".": { import: "./dist/pkg.mjs", require: "./dist/pkg.cjs" } },
        }),
        cdnBody(cdn.fileUrl("pkg@1.0.0/dist/pkg.mjs"), publishedValue),
      ]);
      const result = await buildCdnCaseWithWarnings(appSource, cdn.options);
      expect(valueOf(result)).toBe("published");
      expect(warningsOf(result)).toEqual([
        expect.stringContaining(
          `The bundle contains ${cdn.fileUrl("pkg@1.0.0/dist/pkg.mjs")} in its place.`,
        ),
      ]);
    });

    it("are shared by a second importer: one request for the failed build, and one module", async () => {
      serve([
        ...failed(),
        ...syntheticPackage(cdn, "published", "pkg@1.0.0", "export const state = { count: 0 };"),
        // The library's build names the same build by URL.
        ...syntheticLibrary(
          cdn,
          "cdn-build",
          "lib@1.0.0",
          { name: "pkg", requested: "1.0.0" },
          (pkg) => `export { state as libraryState } from "${pkg}";`,
        ),
      ]);
      const result = await buildCdnCaseWithWarnings(
        `
          import { state } from "pkg@1.0.0";
          import { libraryState } from "lib@1.0.0";
          state.count += 1;
          export const actual = [state === libraryState, libraryState.count];
        `,
        cdn.options,
      );
      expect(valueOf(result)).toEqual([true, 1]);
      expect(cdnModuleIds(result)).toEqual([cdn.buildUrl("lib@1.0.0"), buildUrl].sort());
      // One warning for the module, and no report of two modes: both importers get the
      // published files.
      expect(warningsOf(result)).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
      ]);
    });

    it("resolve relative imports, the browser map, #name imports, and declared dependencies like any published file", async () => {
      serve([
        ...failed(),
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0", {
          browser: { "./lib/platform.js": "./lib/platform.browser.js" },
          imports: { "#internal": "./lib/internal.js" },
          dependencies: { dep: "^2.0.0" },
        }),
        cdnBody(
          cdn.fileUrl("pkg@1.0.0/index.js"),
          `
            import { helper } from "./lib/helper.js";
            import { platform } from "./lib/platform.js";
            import { internal } from "#internal";
            import { version } from "dep";
            export const value = [helper, platform, internal, version];
          `,
        ),
        cdnBody(cdn.fileUrl("pkg@1.0.0/lib/helper.js"), 'export const helper = "helper";'),
        cdnBody(
          cdn.fileUrl("pkg@1.0.0/lib/platform.browser.js"),
          'export const platform = "browser";',
        ),
        cdnBody(cdn.fileUrl("pkg@1.0.0/lib/internal.js"), 'export const internal = "internal";'),
        // The dependency has the range that the package declares, and its own plan: a build.
        syntheticManifest(cdn, "dep", "^2.0.0", "2.3.0"),
        ...syntheticPackage(cdn, "cdn-build", "dep@2.3.0", 'export const version = "2.3.0";'),
      ]);
      const result = await buildCdnCaseWithWarnings(appSource, cdn.options);
      expect(valueOf(result)).toEqual(["helper", "browser", "internal", "2.3.0"]);
      expect(cdnModuleIds(result)).toEqual(
        [
          buildUrl,
          cdn.fileUrl("pkg@1.0.0/lib/helper.js"),
          cdn.fileUrl("pkg@1.0.0/lib/platform.browser.js"),
          cdn.fileUrl("pkg@1.0.0/lib/internal.js"),
          cdn.buildUrl("dep@2.3.0"),
        ].sort(),
      );
      expect(warningsOf(result)).toHaveLength(1);
    });

    it("replace the build of a subpath, with the file that a probe finds for it", async () => {
      const subpathBuild = cdn.buildUrl("pkg@1.0.0/feature");
      const featureUrl = new URL(cdn.fileUrl("pkg@1.0.0/feature"));
      featureUrl.pathname += ".js";
      serve([
        ...failedBuild(subpathBuild, 404, "could not resolve build entry"),
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0"),
        // The probe downloads the file, and the loader of the build takes that response.
        cdnBody(featureUrl.href, publishedValue),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'export { value as actual } from "pkg@1.0.0/feature";',
        cdn.options,
      );
      expect(valueOf(result)).toBe("published");
      expect(cdnModuleIds(result)).toEqual([subpathBuild]);
      expect(warningsOf(result)).toEqual([
        fallbackWarning({
          label: cdn.label,
          buildUrl: subpathBuild,
          reason: "could not resolve build entry",
          status: 404,
          replacedBy: featureUrl.href,
        }),
      ]);
    });

    it("have the exact version that a floating request resolved to", async () => {
      const exactBuild = cdn.buildUrl("pkg@1.4.0");
      serve([
        // The answer for the tag is the `package.json` of the exact version, so the published
        // files need no second request for it.
        syntheticManifest(cdn, "pkg", "latest", "1.4.0"),
        ...failedBuild(exactBuild, 404, "could not resolve build entry"),
        cdnBody(cdn.fileUrl("pkg@1.4.0/index.js"), publishedValue),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'export { value as actual } from "pkg";',
        cdn.options,
      );
      expect(valueOf(result)).toBe("published");
      expect(cdnModuleIds(result)).toEqual([exactBuild]);
      expect(warningsOf(result)).toEqual([
        expect.stringContaining(
          `The bundle contains ${cdn.fileUrl("pkg@1.4.0/index.js")} in its place.`,
        ),
      ]);
    });

    it("load a JSON entry with the JSON loader", async () => {
      const entryUrl = cdn.fileUrl("pkg@1.0.0/index.json");
      serve([
        ...failed(),
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0", { main: "./index.json" }),
        cdnBody(entryUrl, '["MIT", "ISC"]'),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'import ids from "pkg@1.0.0"; export const actual = ids;',
        cdn.options,
      );
      expect(valueOf(result)).toEqual(["MIT", "ISC"]);
    });

    it("replace the build for a dynamic import too", async () => {
      serve([...failed(), ...syntheticPackage(cdn, "published", "pkg@1.0.0", publishedValue)]);
      const result = await buildCdnCaseWithWarnings(
        'export const actual = import("pkg@1.0.0");',
        cdn.options,
      );
      expect(cdnModuleIds(result)).toEqual([buildUrl]);
      expect(warningsOf(result)).toHaveLength(1);
    });

    it("are an empty module when the browser field of the package turns its entry off", async () => {
      serve([
        ...failed(),
        syntheticManifest(cdn, "pkg", "1.0.0", "1.0.0", { browser: { "./index.js": false } }),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'import pkg from "pkg@1.0.0"; export const actual = Object.keys(pkg);',
        cdn.options,
      );
      expect(valueOf(result)).toEqual([]);
      expect(warningsOf(result)).toEqual([
        fallbackWarning({
          label: cdn.label,
          buildUrl,
          reason: "could not resolve build entry",
          status: 404,
          replacedBy: 'an empty module, because the "browser" field of pkg turns its entry off,',
        }),
      ]);
    });
  });

  it("come from the CDN of the request, which the resolvePackage hook can set, and the hook is not asked again", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    serve([
      ...failedBuild(buildUrl, 500, "Failed to bundle pkg@1.0.0 as ESM."),
      ...syntheticPackage(jsdelivr, "published", "pkg@1.0.0", publishedValue),
    ]);
    let calls = 0;
    const result = await buildCdnCaseWithWarnings(appSource, {
      cdn: "esm",
      resolvePackage() {
        calls += 1;
        return { cdn: "jsdelivr" };
      },
    });
    expect(valueOf(result)).toBe("published");
    expect(cdnModuleIds(result)).toEqual([buildUrl]);
    expect(calls).toBe(1);
  });

  it("can be the module of another package, when the browser field maps the entry to it", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    const otherBuild = jsdelivr.buildUrl("other@2.0.0");
    serve([
      ...failedBuild(buildUrl, 404, "Couldn't find the requested file."),
      syntheticManifest(jsdelivr, "pkg", "1.0.0", "1.0.0", {
        browser: { "./index.js": "other" },
        dependencies: { other: "2.0.0" },
      }),
      cdnBody(otherBuild, 'export const value = "other";'),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource, jsdelivr.options);
    expect(valueOf(result)).toBe("other");
    expect(warningsOf(result)).toEqual([
      expect.stringContaining(`The bundle contains ${otherBuild} in its place.`),
    ]);
  });
});

describe("a failed build whose published files fail too", () => {
  it("is one error that names both failures when the package does not export the path", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0/missing");
    serve([
      ...failedBuild(buildUrl, 404, "Couldn't find the requested file."),
      syntheticManifest(jsdelivr, "pkg", "1.0.0", "1.0.0", { exports: { ".": "./index.js" } }),
    ]);
    const failure = await buildFailureOf('import "pkg@1.0.0/missing";', jsdelivr.options);
    expect(errorsOf(failure)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^${bothFailed.replaceAll(".", "\\.")} jsDelivr could not build ${buildUrl.replaceAll(/[.+?]/gu, "\\$&")}: Couldn't find the requested file \\(HTTP 404\\)\\. Published files of pkg@1\\.0\\.0/missing: .*missing`,
          "u",
        ),
      ),
    ]);
    expect(failure.warnings).toEqual([]);
  });

  it("is one error that names both failures when the published file cannot be loaded", async () => {
    const buildUrl = esmSh.buildUrl("pkg@1.0.0");
    const entryUrl = esmSh.fileUrl("pkg@1.0.0/index.js");
    serve([
      ...failedBuild(buildUrl, 500, "cjsModuleLexer: failed to parse module"),
      syntheticManifest(esmSh, "pkg", "1.0.0", "1.0.0"),
      { url: entryUrl, response: () => new HttpResponse(null, { status: 404 }) },
    ]);
    const failure = await buildFailureOf(appSource, esmSh.options);
    expect(errorsOf(failure)).toEqual([
      `${bothFailed} esm.sh could not build ${buildUrl}: cjsModuleLexer: failed to parse module (HTTP 500). Published files of pkg@1.0.0: failed to load ${entryUrl}: 404`,
    ]);
  });

  it("is one error that names both failures when the package has no package.json either", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@9.9.9");
    const rootUrl = `${jsdelivr.base}/pkg@9.9.9`;
    const notFound = () => new HttpResponse("Couldn't find the requested file.", { status: 404 });
    serve([
      { url: buildUrl, response: notFound },
      { url: `${rootUrl}/package.json`, response: notFound },
      // Without a `package.json` the plugin requests the package URL as written.
      { url: rootUrl, response: notFound },
    ]);
    const failure = await buildFailureOf('import "pkg@9.9.9";', jsdelivr.options);
    expect(errorsOf(failure)).toEqual([
      `${bothFailed} jsDelivr could not build ${buildUrl}: Couldn't find the requested file (HTTP 404). Published files of pkg@9.9.9: failed to load ${rootUrl}: 404`,
    ]);
  });

  it("is one error when the browser field maps the entry to an import that stays external", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    serve([
      ...failedBuild(buildUrl, 404, "Couldn't find the requested file."),
      syntheticManifest(jsdelivr, "pkg", "1.0.0", "1.0.0", { browser: { "./index.js": "other" } }),
    ]);
    const failure = await buildFailureOf(appSource, {
      ...jsdelivr.options,
      resolvePackage: (request) => (request.name === "other" ? { external: true } : undefined),
    });
    expect(errorsOf(failure)).toEqual([
      `${bothFailed} jsDelivr could not build ${buildUrl}: Couldn't find the requested file (HTTP 404). Published files of pkg@1.0.0: the entry is the external import "other".`,
    ]);
  });
});

describe("the report of two modes after published files replaced a build", () => {
  const twoModes =
    'Two modes of one package are in the bundle: pkg@1.0.0 as a CDN build, which <stdin> imports, and as published files, which <stdin> imports. The CDN build and the published files are two modules, so the bundle contains the package twice. To load the published files everywhere, add packages: { "pkg": { mode: "published" } } to the plugin options.';

  describe.each(autoBuildCdns)("on $label", (cdn) => {
    const buildUrl = cdn.buildUrl("pkg@1.0.0");
    const failed = () => failedBuild(buildUrl, 404, "could not resolve build entry");

    it("is not written for a require() of the package: its view hands on the published files in the module of the build", async () => {
      // The app imports the package, so it is shared, and its require() reads the module of
      // the build through a CommonJS view. That module holds the published file now. The
      // ledger proves that the file is requested one time.
      serve([
        ...failed(),
        ...syntheticPackage(cdn, "published", "pkg@1.0.0", 'exports.value = "published";'),
      ]);
      const result = await buildCdnCaseWithWarnings(
        `import { value } from "pkg";
         export const actual = [value, require("pkg").value];`,
        { ...cdn.options, versions: { pkg: "1.0.0" } },
      );
      expect(valueOf(result)).toEqual(["published", "published"]);
      expect(warningsOf(result)).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
      ]);
      expect(cdnModuleIds(result)).toEqual([buildUrl]);
    });

    it("is not written for a require() of a package that is not shared: the module counts as published files", async () => {
      // The build of "lib" fails, and its published file requires "pkg", which is not shared.
      // The published file of "pkg" requires a file of its own by name.
      const libraryBuildUrl = cdn.buildUrl("lib@1.0.0");
      serve([
        ...failedBuild(libraryBuildUrl, 404, "could not resolve build entry"),
        ...syntheticPackage(cdn, "published", "lib@1.0.0", 'module.exports = require("pkg");', {
          fields: { dependencies: { pkg: "1.0.0" } },
        }),
        ...syntheticPackage(
          cdn,
          "published",
          "pkg@1.0.0",
          'exports.value = require("pkg/other.js").other;',
        ),
        cdnBody(cdn.fileUrl("pkg@1.0.0/other.js"), 'exports.other = "published";'),
      ]);
      const result = await buildCdnCaseWithWarnings(
        'export { value as actual } from "lib@1.0.0";',
        {
          ...cdn.options,
        },
      );
      expect(valueOf(result)).toBe("published");
      expect(warningsOf(result)).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
      ]);
    });

    it("is written when the replacement requires another file of the shared package by name, which has a build", async () => {
      // A require() of a shared package follows the import of the same path, whoever asks. So
      // the published entry and the build of the other file are in the bundle, as they are
      // when the app imports both.
      serve([
        ...failed(),
        ...syntheticPackage(
          cdn,
          "published",
          "pkg@1.0.0",
          'exports.value = require("pkg/other.js").other;',
        ),
        cdnBody(cdn.buildUrl("pkg@1.0.0/other.js"), 'export const other = "built";'),
      ]);
      const result = await buildCdnCaseWithWarnings('export { value as actual } from "pkg";', {
        ...cdn.options,
        versions: { pkg: "1.0.0" },
      });
      expect(valueOf(result)).toBe("built");
      expect(warningsOf(result).sort()).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
        'Two modes of one package are in the bundle: pkg@1.0.0 as a CDN build, which pkg@1.0.0 requires, and as published files, which <stdin> imports. The CDN build and the published files are two modules, so the bundle contains the package twice. To load the published files everywhere, add packages: { "pkg": { mode: "published" } } to the plugin options.',
      ]);
    });

    const twoBuildsSource = `
      import { value } from "pkg@1.0.0";
      import { feature } from "pkg@1.0.0/feature";
      export const actual = [value, feature];
    `;
    const twoBuilds = () => [
      ...failed(),
      ...syntheticPackage(cdn, "published", "pkg@1.0.0", publishedValue),
      // The build of the subpath works, so the package is in the bundle in two modes.
      cdnBody(cdn.buildUrl("pkg@1.0.0/feature"), 'export const feature = "built";'),
    ];

    it("is written when another build of the package is in the bundle", async () => {
      serve(twoBuilds());
      const result = await buildCdnCaseWithWarnings(twoBuildsSource, cdn.options);
      expect(valueOf(result)).toEqual(["published", "built"]);
      expect(warningsOf(result).sort()).toEqual([
        expect.stringContaining("Published files replaced a CDN build that failed."),
        twoModes,
      ]);
    });

    it('is a build error with duplicates: "error"', async () => {
      serve(twoBuilds());
      const failure = await buildFailureOf(twoBuildsSource, {
        ...cdn.options,
        duplicates: "error",
      });
      expect(errorsOf(failure)).toEqual([twoModes]);
    });
  });
});

describe("a rebuild of one esbuild context", () => {
  it("requests the build again and replaces it again, with its warning", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    const watch = await context({
      stdin: { contents: appSource },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports(jsdelivr.options)],
    });
    try {
      for (const build of ["first", "second"]) {
        // A failed build is never kept, so each build requests it again. The published files
        // that replace it are kept in memory after the first build.
        serve([
          ...failedBuild(buildUrl, 404, "Couldn't find the requested file."),
          ...(build === "first"
            ? syntheticPackage(jsdelivr, "published", "pkg@1.0.0", publishedValue)
            : []),
        ]);
        const result = await watch.rebuild();
        expect(valueOf(result), `${build} build`).toBe("published");
        expect(warningsOf(result), `${build} build`).toEqual([
          expect.stringContaining("Published files replaced a CDN build that failed."),
        ]);
        serve.verify();
      }
    } finally {
      await watch.dispose();
    }
  });

  it("uses the build when the CDN can make it in the next build", async () => {
    const buildUrl = jsdelivr.buildUrl("pkg@1.0.0");
    const watch = await context({
      stdin: { contents: appSource },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports(jsdelivr.options)],
    });
    try {
      serve([
        ...failedBuild(buildUrl, 500, "Failed to bundle pkg@1.0.0 as ESM."),
        ...syntheticPackage(jsdelivr, "published", "pkg@1.0.0", publishedValue),
      ]);
      expect(valueOf(await watch.rebuild())).toBe("published");
      serve.verify();

      serve([cdnBody(buildUrl, 'export const value = "built";')]);
      const second = await watch.rebuild();
      expect(valueOf(second)).toBe("built");
      expect(warningsOf(second)).toEqual([]);
    } finally {
      await watch.dispose();
    }
  });
});
