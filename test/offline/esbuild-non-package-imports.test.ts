import type { BuildOptions, Platform } from "esbuild";
import { build } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  buildFeatureWithWarnings,
  cdnModuleIds,
  featureBuildOptions,
  outputImports,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import {
  esmSh,
  jsdelivr,
  modeOptions,
  publishedFiles,
  publishedPackage,
  unpkg,
} from "./synthetic-cdn-packages";
import { syntheticManifest } from "./synthetic-cdn-packages";

// Imports that name no npm package: relative and absolute paths, Node builtins, "#name"
// imports of the user's own package.json, URLs of each scheme, and specifiers that are not
// valid package names. The request ledger is strict: a request for such a specifier fails
// the test, because no route serves it.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-not-packages-");

const runnable: BuildOptions = { format: "iife", globalName: "result" };
const platforms: Platform[] = ["browser", "node", "neutral"];
const kept = (path: string) => ({ path, kind: "import-statement", external: true });

function projectOptions(entry: string, plugin: Options, options: BuildOptions = {}): BuildOptions {
  return featureBuildOptions(plugin, {
    absWorkingDir: project.root,
    entryPoints: [entry],
    ...runnable,
    ...options,
  });
}

async function buildProject(entry: string, plugin: Options, options: BuildOptions = {}) {
  const result = await build(projectOptions(entry, plugin, options));
  expect(result.warnings).toEqual([]);
  return { result, actual: readCdnCaseValue(result.outputFiles?.[0]?.text ?? "") };
}

describe("a path to a file of the user", () => {
  const dep = () => publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const dep = 40;" });

  it('bundles import "./local" from disk beside a package from the CDN', async () => {
    await project.write({
      "main.js":
        'import { dep } from "dep@1.0.0"; import { local } from "./local"; export const actual = dep + local;',
      "local.js": "export const local = 2;",
    });
    serve(dep());
    const { result, actual } = await buildProject("main.js", unpkg.options);
    expect(actual).toBe(42);
    expect(Object.keys(result.metafile?.inputs ?? {}).sort()).toEqual([
      "cdn-imports:https://unpkg.com/dep@1.0.0/index.js",
      "local.js",
      "main.js",
    ]);
  });

  it.each([
    { name: "UNPKG", plugin: unpkg.options, routes: dep },
    {
      // jsDelivr reads a path that starts with "/npm/" as a path of its own pages.
      name: "jsDelivr",
      plugin: modeOptions(jsdelivr, "published"),
      routes: () =>
        publishedPackage(jsdelivr, "dep@1.0.0", { "index.js": "export const dep = 40;" }),
    },
  ])(
    "leaves an absolute path of the file system to esbuild on $name",
    async ({ plugin, routes }) => {
      await project.write({ "lib/local.js": "export const local = 2;" });
      await project.write({
        "main.js": `import { dep } from "dep@1.0.0"; import { local } from ${JSON.stringify(project.path("lib", "local.js"))}; export const actual = dep + local;`,
      });
      serve(routes());
      const { actual } = await buildProject("main.js", plugin);
      expect(actual).toBe(42);
    },
  );

  it("passes a relative import to relativeImportsHandler and uses its answer", async () => {
    await project.write({
      "main.js": 'export { actual } from "./missing.js";',
      "replacement.js": 'export const actual = "replacement";',
    });
    const seen: string[] = [];
    const { actual } = await buildProject("main.js", {
      ...unpkg.options,
      relativeImportsHandler(args) {
        seen.push(args.path);
        return { path: project.path("replacement.js") };
      },
    });
    expect(actual).toBe("replacement");
    expect(seen).toEqual(["./missing.js"]);
  });
});

describe("Node builtins", () => {
  const source =
    'import fs from "node:fs"; import path from "path"; export const actual = [fs, path];';

  // README, "How imports resolve": Node builtins stay external. esbuild alone reports an
  // error for "path" in a browser build, because a browser has no such module.
  it.each(platforms)(
    "keeps node:fs and path external in a file of the user for platform %s",
    async (platform) => {
      const result = await buildFeature(source, unpkg.options, { format: "esm", platform });
      expect(outputImports(result)).toEqual([kept("node:fs"), kept("path")]);
      expect(cdnModuleIds(result)).toEqual([]);
    },
  );

  it.each(platforms)(
    "keeps node:fs and path external inside a CDN module for platform %s",
    async (platform) => {
      serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": source }));
      const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
        format: "esm",
        platform,
      });
      expect(outputImports(result)).toEqual([kept("node:fs"), kept("path")]);
    },
  );

  it("fails with esbuild's own error for path in a browser build without the plugin", async () => {
    const errors = await buildErrors(
      build({
        stdin: { contents: 'import path from "path"; export const actual = path;' },
        bundle: true,
        logLevel: "silent",
        write: false,
      }),
    );
    expect(errors).toEqual(['Could not resolve "path"']);
  });
});

describe('import "#name" in a file of the user', () => {
  it("leaves a name that the user's package.json maps to a file to esbuild", async () => {
    await project.write({
      "package.json": { name: "app", imports: { "#internal": "./src/internal.js" } },
      "src/main.js": 'export { actual } from "#internal";',
      "src/internal.js": "export const actual = 42;",
    });
    const { result, actual } = await buildProject("src/main.js", unpkg.options);
    expect(actual).toBe(42);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  // esbuild behaviour: esbuild resolves "#dep" in its own resolver and looks for the package
  // that it maps to in node_modules. It does not ask a plugin about that package, so the
  // plugin cannot load it from the CDN.
  it("fails in esbuild for a name that the user's package.json maps to a package", async () => {
    await project.write({
      "package.json": { name: "app", imports: { "#dep": "dep" } },
      "src/main.js": 'export { actual } from "#dep";',
    });
    const errors = await buildErrors(build(projectOptions("src/main.js", unpkg.options)));
    expect(errors).toEqual(['Could not resolve "#dep"']);
  });
});

describe("a URL as the specifier", () => {
  it("loads an https:// URL as written, and a relative import in it against that URL", async () => {
    // No route serves a package.json: a URL import is no package request.
    serve([
      cdnBody("https://example.test/lib/x.js", 'export { actual } from "./y.js";'),
      cdnBody("https://example.test/lib/y.js", "export const actual = 42;"),
    ]);
    const result = await buildFeature(
      'export { actual } from "https://example.test/lib/x.js";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual([
      "https://example.test/lib/x.js",
      "https://example.test/lib/y.js",
    ]);
  });

  it("resolves a relative import against the URL that a redirect leads to", async () => {
    serve([
      {
        url: "https://example.test/latest/x.js",
        response: () => HttpResponse.redirect("https://example.test/v2/x.js", 302),
      },
      cdnBody("https://example.test/v2/x.js", 'export { actual } from "./y.js";'),
      cdnBody("https://example.test/v2/y.js", "export const actual = 42;"),
    ]);
    const result = await buildFeature(
      'export { actual } from "https://example.test/latest/x.js";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // README, `network`: the plugin requests https: URLs only, unless `network.protocols` allows
  // http: too. No route serves the URL in the first build: the plugin sends no request.
  it("refuses an http:// URL by default, and loads it as written when network.protocols allows http:", async () => {
    const source = 'export { actual } from "http://example.test/x.js";';
    const errors = await buildErrors(buildFeature(source, unpkg.options, runnable));
    expect(errors).toEqual([
      'Refused to request http://example.test/x.js: the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.',
    ]);

    serve([cdnBody("http://example.test/x.js", "export const actual = 42;")]);
    const result = await buildFeature(
      source,
      { ...unpkg.options, network: { protocols: ["https:", "http:"] } },
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("leaves a data: URL in a file of the user to esbuild", async () => {
    const result = await buildFeature(
      'import value from "data:text/javascript,export default 42"; export const actual = value;',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("leaves a data: URL inside a CDN module to esbuild", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'import value from "data:application/json,42"; export const actual = value;',
      }),
    );
    const result = await buildFeature(
      'export { actual } from "dep@1.0.0";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // esbuild behaviour: esbuild 0.25 resolves no "file:" URL, with the plugin or without it.
  it("fails in esbuild for a file: URL, and the plugin requests nothing", async () => {
    await project.write({ "local.js": "export const actual = 42;" });
    const errors = await buildErrors(
      buildFeature(`import "file://${project.path("local.js")}";`, unpkg.options, runnable),
    );
    expect(errors).toEqual([`Could not resolve "file://${project.path("local.js")}"`]);
  });

  // README, "How imports resolve": inside a package, an import such as "cloudflare:email"
  // stays external, with a warning.
  it("keeps a runtime scheme inside a CDN module external, with a warning", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": 'import "cloudflare:email";' }));
    const result = await buildFeatureWithWarnings('import "dep@1.0.0";', unpkg.options, {
      format: "esm",
    });
    expect(outputImports(result)).toEqual([kept("cloudflare:email")]);
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining('"cloudflare:email" is provided by the runtime'),
    ]);
  });

  // README, "How imports resolve": the same rule holds in a file of the user.
  it.each(["cloudflare:email", "bun:sqlite", "node:not-a-builtin", "virtual:config"])(
    "keeps %s in a file of the user external, with the same warning",
    async (specifier) => {
      const result = await buildFeatureWithWarnings(`import "${specifier}";`, unpkg.options, {
        format: "esm",
      });
      expect(outputImports(result)).toEqual([kept(specifier)]);
      expect(result.warnings.map(({ text }) => text)).toEqual([
        `"${specifier}" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild's "external" option to remove this warning.`,
      ]);
    },
  );

  it("leaves a name with a scheme that `exclude` lists to esbuild and to the plugins after it", async () => {
    const errors = await buildErrors(
      buildFeature(
        'import "virtual:config";',
        { ...unpkg.options, exclude: ["virtual:config"] },
        { format: "esm" },
      ),
    );
    expect(errors).toEqual(['Could not resolve "virtual:config"']);
  });

  it("keeps a runtime scheme in a file of the user external when `external` lists it", async () => {
    const result = await buildFeature('import "cloudflare:email";', unpkg.options, {
      format: "esm",
      external: ["cloudflare:*"],
    });
    expect(outputImports(result)).toEqual([kept("cloudflare:email")]);
  });
});

describe("a package name with a query or a fragment", () => {
  // Unclear: for a package in node_modules esbuild resolves "dep?worker" to the entry of
  // "dep" and keeps the query. The plugin does not accept the name and leaves it to esbuild,
  // which finds no such package on disk. The README does not name a query on a bare import.
  it.each(["dep?worker", "dep#fragment"])(
    "leaves %s to esbuild, which cannot resolve it, and requests nothing",
    async (specifier) => {
      const errors = await buildErrors(
        buildFeature(`import ${JSON.stringify(specifier)};`, unpkg.options, runnable),
      );
      expect(errors).toEqual([`Could not resolve "${specifier}"`]);
    },
  );

  // README, "Checks that are always on": with a version in front of it, the plugin reads the
  // specifier as the package "dep", and the query or the fragment as a part of the version. In
  // a URL that text would start the query, as in "https://unpkg.com/dep@1.0.0?worker/package.json".
  // So the import is a build error, and the plugin requests nothing. The error says what to
  // write for a URL with a query and for build settings.
  const advice =
    'An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.';

  it.each([
    { specifier: "dep@1.0.0?worker", part: 'the version "1.0.0?worker" has a "?"' },
    { specifier: "dep@1.0.0#fragment", part: 'the version "1.0.0#fragment" has a "#"' },
    { specifier: "dep@1.0.0/file.js?worker", part: 'the path "/file.js?worker" has a "?"' },
    { specifier: "dep/file.js#fragment", part: 'the path "/file.js#fragment" has a "#"' },
  ])(
    "reports an error for $specifier in a file of the user, and requests nothing",
    async ({ specifier, part }) => {
      const errors = await buildErrors(
        buildFeature(`import ${JSON.stringify(specifier)};`, unpkg.options, runnable),
      );
      expect(errors).toEqual([`Cannot import ${JSON.stringify(specifier)}: ${part}. ${advice}`]);
    },
  );

  it("reports the same error for dep@1.0.0?worker inside a CDN module, and requests nothing for it", async () => {
    serve(publishedPackage(unpkg, "lib@1.0.0", { "index.js": 'import "dep@1.0.0?worker";' }));
    const errors = await buildErrors(buildFeature('import "lib@1.0.0";', unpkg.options, runnable));
    expect(errors).toEqual([
      `Cannot import "dep@1.0.0?worker": the version "1.0.0?worker" has a "?". ${advice}`,
    ]);
  });

  // Inside a CDN module no plugin and no file on disk can give the name a meaning, so the
  // import is an error of the plugin there too. The specifier parser does not accept the name.
  it.each(["dep?worker", "dep#fragment"])(
    "reports an error for %s inside a CDN module, and requests nothing for it",
    async (specifier) => {
      serve(
        publishedPackage(unpkg, "lib@1.0.0", {
          "index.js": `import ${JSON.stringify(specifier)};`,
        }),
      );
      const errors = await buildErrors(
        buildFeature('import "lib@1.0.0";', unpkg.options, runnable),
      );
      expect(errors).toEqual([
        `Cannot resolve ${specifier}: Error: Invalid package name: ${specifier}`,
      ]);
    },
  );
});

describe('a package name with a trailing slash: import "dep/"', () => {
  const source = `
    import { token as plain } from "dep@1.0.0";
    import { token as slash } from "dep@1.0.0/";
    export const actual = plain === slash;
  `;
  const tokenModule = "export const token = {};";

  it("is the same module as the package for published files", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": tokenModule }));
    const result = await buildFeature(source, unpkg.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(true);
    expect(cdnModuleIds(result)).toEqual([unpkg.fileUrl("dep@1.0.0/index.js")]);
  });

  it("is the same module as the package for a CDN build on jsDelivr", async () => {
    serve([cdnBody(jsdelivr.buildUrl("dep@1.0.0"), tokenModule)]);
    const result = await buildFeature(source, jsdelivr.options, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(true);
    expect(cdnModuleIds(result)).toEqual([jsdelivr.buildUrl("dep@1.0.0")]);
  });

  // The slash is no part of the URL of the build. "https://esm.sh/dep@1.0.0/?target=es2022"
  // would be a second module ID for the package, and the bundle would have two copies of it.
  it.each([
    { name: "esm.sh", plugin: esmSh.options, module: esmSh.buildUrl("dep@1.0.0") },
    {
      name: "esm.unpkg.com",
      plugin: modeOptions(unpkg, "cdn-build"),
      module: unpkg.buildUrl("dep@1.0.0"),
    },
  ])("is the same module as the package for a CDN build on $name", async ({ plugin, module }) => {
    serve([cdnBody(module, tokenModule)]);
    const result = await buildFeature(source, plugin, runnable);
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(true);
    expect(cdnModuleIds(result)).toEqual([module]);
  });
});

describe("a specifier that is no valid package name", () => {
  // The plugin leaves each of these to esbuild and requests nothing. esbuild looks for a
  // package of that name on disk and reports its own error.
  it.each([
    { name: "an empty specifier", specifier: "" },
    { name: "a name with a space", specifier: "my dep" },
    { name: "a Windows path with a drive letter", specifier: "C:\\project\\local.js" },
    { name: "a Windows path with backslashes", specifier: "lib\\local.js" },
    { name: "a name that starts with a dot and has no slash", specifier: ".hidden" },
  ])("leaves $name to esbuild, which cannot resolve it", async ({ specifier }) => {
    const errors = await buildErrors(
      buildFeature(`import ${JSON.stringify(specifier)};`, unpkg.options, runnable),
    );
    expect(errors).toEqual([`Could not resolve ${JSON.stringify(specifier)}`]);
  });

  // npm has old packages with upper case in the name, such as JSONStream. A CDN compares the
  // name by its exact letters, so the plugin requests it as written.
  it("requests a name with upper case as written", async () => {
    serve([
      syntheticManifest(unpkg, "JSONStream", "latest", "1.3.5"),
      ...publishedFiles(unpkg, "JSONStream@1.3.5", { "index.js": "export const actual = 42;" }),
    ]);
    const result = await buildFeature(
      'export { actual } from "JSONStream";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/JSONStream@1.3.5/index.js"]);
  });
});
