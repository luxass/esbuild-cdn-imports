import { mkdir, symlink } from "node:fs/promises";

import type { BuildOptions, Plugin } from "esbuild";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import {
  buildFeature,
  cdnModuleIds,
  featureBuildOptions,
  outputImports,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import {
  esmSh,
  modeOptions,
  publishedFiles,
  publishedManifest,
  publishedPackage,
  unpkg,
} from "./synthetic-cdn-packages";
import {
  syntheticCdnModes,
  syntheticManifest,
  syntheticModuleId,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// esbuild's resolution options beside the plugin. esbuild asks the plugin about an import
// before it applies its own resolver, so an option of that resolver reaches an import only if
// the plugin leaves the import to esbuild or applies the option itself. The request ledger is
// strict: a request for a package that an option should keep away from the CDN fails the test.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-resolution-");

const runnable: BuildOptions = { format: "iife", globalName: "result" };

function projectOptions(entry: string, plugin: Options, options: BuildOptions = {}): BuildOptions {
  return featureBuildOptions(plugin, {
    absWorkingDir: project.root,
    entryPoints: [entry],
    ...runnable,
    ...options,
  });
}

/** Bundles an entry file of the temporary project and returns the build and the `actual` export. */
async function buildProject(entry: string, plugin: Options, options: BuildOptions = {}) {
  const result = await build(projectOptions(entry, plugin, options));
  expect(result.warnings).toEqual([]);
  return { result, actual: readCdnCaseValue(result.outputFiles?.[0]?.text ?? "") };
}

describe("alias", () => {
  const preactCompat = () => [
    syntheticManifest(unpkg, "preact", "latest", "10.26.9", {
      exports: { "./compat": "./compat/index.js", "./compat/jsx-runtime": "./compat/jsx.js" },
    }),
    ...publishedFiles(unpkg, "preact@10.26.9", {
      "compat/index.js": 'export const actual = "preact/compat";',
    }),
  ];

  // esbuild applies `alias` in its own resolver, after the plugins. The plugin answers for
  // "react" first, so it applies the option itself. No route serves react.
  it('requests preact/compat for import "react" with alias { react: "preact/compat" }', async () => {
    serve(preactCompat());
    const result = await buildFeature('export { actual } from "react";', unpkg.options, {
      ...runnable,
      alias: { react: "preact/compat" },
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("preact/compat");
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/preact@10.26.9/compat/index.js"]);
  });

  // The same for an import inside a CDN module.
  it("applies the alias to an import of react inside a CDN module", async () => {
    serve([
      ...publishedPackage(unpkg, "lib@1.0.0", { "index.js": 'export { actual } from "react";' }),
      ...preactCompat(),
    ]);
    const result = await buildFeature('export { actual } from "lib@1.0.0";', unpkg.options, {
      ...runnable,
      alias: { react: "preact/compat" },
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("preact/compat");
  });

  // esbuild appends the subpath of the import to the alias, so "react/jsx-runtime" becomes
  // "preact/compat/jsx-runtime".
  it("appends the subpath of the import to the alias", async () => {
    serve([
      syntheticManifest(unpkg, "preact", "latest", "10.26.9", {
        exports: { "./compat/jsx-runtime": "./compat/jsx.js" },
      }),
      ...publishedFiles(unpkg, "preact@10.26.9", {
        "compat/jsx.js": 'export const actual = "preact/compat/jsx-runtime";',
      }),
    ]);
    const result = await buildFeature(
      'export { actual } from "react/jsx-runtime";',
      unpkg.options,
      { ...runnable, alias: { react: "preact/compat" } },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("preact/compat/jsx-runtime");
  });

  // An alias can name a file of the project. The plugin leaves such an import to esbuild.
  it("leaves an import whose alias names a local file to esbuild", async () => {
    await project.write({
      "src/main.js": 'export { actual } from "settings";',
      "src/settings.js": 'export const actual = "local settings";',
    });
    const { result, actual } = await buildProject("src/main.js", unpkg.options, {
      alias: { settings: "./src/settings.js" },
    });
    expect(actual).toBe("local settings");
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("requests a package that no alias names as before", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      alias: { react: "preact/compat" },
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });
});

describe("external", () => {
  const kept = (path: string) => ({ path, kind: "import-statement", external: true });

  it.each([
    { name: "a package name", external: ["dep"], specifier: "dep" },
    { name: "a subpath of an external package name", external: ["dep"], specifier: "dep/sub" },
    { name: "an exact subpath", external: ["dep/sub"], specifier: "dep/sub" },
    { name: "a * pattern for a file type", external: ["*.css"], specifier: "dep/style.css" },
    { name: "a * pattern for a name prefix", external: ["dep-*"], specifier: "dep-extra" },
  ])("keeps $name in the bundle and requests nothing", async ({ external, specifier }) => {
    const result = await buildFeature(`import ${JSON.stringify(specifier)};`, unpkg.options, {
      format: "esm",
      external,
    });
    expect(outputImports(result)).toEqual([kept(specifier)]);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("requests the package itself when only one of its subpaths is external", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await buildFeature(
      'import "dep/sub"; export { actual } from "dep@1.0.0";',
      unpkg.options,
      { format: "esm", external: ["dep/sub"] },
    );
    expect(outputImports(result)).toEqual([kept("dep/sub")]);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/dep@1.0.0/index.js"]);
  });

  it.each(syntheticCdnModes)(
    "keeps an external package that a module from $name as $mode imports by name",
    async ({ cdn, mode }) => {
      // A published file imports "peer". A CDN build that was made with `build.external`
      // has the same bare import.
      serve(syntheticPackage(cdn, mode, "lib@1.0.0", 'export { actual } from "peer";'));
      const result = await buildFeature(
        'export { actual } from "lib@1.0.0";',
        modeOptions(cdn, mode),
        { format: "esm", external: ["peer"] },
      );
      expect(outputImports(result)).toEqual([kept("peer")]);
      expect(cdnModuleIds(result)).toEqual([syntheticModuleId(cdn, mode, "lib@1.0.0")]);
    },
  );

  // README, "How imports resolve": an entry of `external` names a package without a version,
  // and it also matches an import that has one. The import stays as written.
  it.each([
    { external: ["dep"], specifier: "dep@1.0.0" },
    { external: ["dep"], specifier: "dep@1.0.0/sub" },
    { external: ["dep/sub"], specifier: "dep@^1.2.0/sub" },
    { external: ["@scope/dep"], specifier: "@scope/dep@1.0.0/sub.js" },
    { external: ["@scope/*"], specifier: "@scope/dep@1.0.0" },
    { external: ["dep/*"], specifier: "dep@1.0.0/sub" },
  ])(
    "keeps $specifier in the bundle as written for external: $external",
    async ({ external, specifier }) => {
      const result = await buildFeature(`import ${JSON.stringify(specifier)};`, unpkg.options, {
        format: "esm",
        external,
      });
      expect(outputImports(result)).toEqual([kept(specifier)]);
      expect(cdnModuleIds(result)).toEqual([]);
    },
  );

  it("requests an import with a version when `external` lists only another subpath of the package", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
      external: ["dep/sub"],
    });
    expect(outputImports(result)).toEqual([]);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/dep@1.0.0/index.js"]);
  });

  // esbuild reads `external` after the plugins, so the plugin reads the option itself before
  // it answers for an https:// import. No route serves the URL.
  it("keeps a URL import in a file of the user that `external` matches", async () => {
    const result = await buildFeature('import "https://example.test/widget.js";', unpkg.options, {
      format: "esm",
      external: ["https://example.test/*"],
    });
    expect(outputImports(result)).toEqual([kept("https://example.test/widget.js")]);
  });

  it("keeps a URL import inside a CDN module that `external` matches", async () => {
    serve(
      publishedPackage(unpkg, "lib@1.0.0", {
        "index.js": 'import "https://example.test/widget.js";',
      }),
    );
    const result = await buildFeature('import "lib@1.0.0";', unpkg.options, {
      format: "esm",
      external: ["https://example.test/*"],
    });
    expect(outputImports(result)).toEqual([kept("https://example.test/widget.js")]);
  });
});

describe('packages: "external"', () => {
  // README, "How imports resolve": with this esbuild option the plugin leaves every package
  // import to esbuild, which keeps it in the output. esbuild resolves an import only for
  // source that has a directory, so each entry here has one. No route serves a package.
  const externalPackages = (source: string, options: BuildOptions = {}): BuildOptions => ({
    stdin: { contents: source, resolveDir: project.root },
    format: "esm",
    packages: "external",
    ...options,
  });
  const keptImport = (path: string) => ({ path, kind: "import-statement", external: true });

  it.each(["dep", "dep@1.0.0", "dep/sub", "@scope/dep", "node:fs", "cloudflare:email"])(
    "leaves %s to esbuild, which keeps it in the output, and requests nothing",
    async (specifier) => {
      const source = `import ${JSON.stringify(specifier)};`;
      const result = await buildFeature(source, unpkg.options, externalPackages(source));
      expect(outputImports(result)).toEqual([keptImport(specifier)]);
      expect(cdnModuleIds(result)).toEqual([]);
    },
  );

  it("still bundles a relative import beside the external packages", async () => {
    await project.write({ "local.js": "export const local = 42;" });
    const source = 'import "dep"; export { local } from "./local.js";';
    const result = await buildFeature(source, unpkg.options, externalPackages(source));
    expect(outputImports(result)).toEqual([keptImport("dep")]);
    expect(result.outputFiles[0]?.text).toContain("local = 42");
  });

  it("lets esbuild apply `alias` to the import before it keeps the target external", async () => {
    const source = 'import "react";';
    const result = await buildFeature(
      source,
      unpkg.options,
      externalPackages(source, { alias: { react: "preact/compat" } }),
    );
    expect(outputImports(result)).toEqual([keptImport("preact/compat")]);
  });

  it("keeps a package import of a module that the user imports by URL external too", async () => {
    // An https:// URL is no package import, so the plugin still loads it.
    serve([cdnBody("https://example.test/widget.js", 'export { actual } from "dep";')]);
    const source = 'export { actual } from "https://example.test/widget.js";';
    const result = await buildFeature(source, unpkg.options, externalPackages(source));
    expect(outputImports(result)).toEqual([keptImport("dep")]);
    expect(cdnModuleIds(result)).toEqual(["https://example.test/widget.js"]);
  });

  it("keeps a package that a stylesheet of the user imports external, and bundles the file beside it", async () => {
    await project.write({ "local.css": ".local { color: blue; }" });
    const source = '@import "local.css";\n@import "pkg/style.css";';
    const result = await buildFeature(source, unpkg.options, {
      ...externalPackages(source),
      stdin: { contents: source, loader: "css", resolveDir: project.root },
      outdir: "out",
    });
    expect(outputImports(result)).toEqual([
      { path: "pkg/style.css", kind: "import-rule", external: true },
    ]);
    expect(result.outputFiles[0]?.text).toContain(".local");
  });
});

describe("conditions and mainFields", () => {
  const conditional = {
    exports: { custom: "./custom.js", import: "./import.js", default: "./default.js" },
  };

  it("selects the file of a custom condition from the exports of published files", async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "custom.js": 'export const actual = "custom";' },
        conditional,
      ),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      conditions: ["custom"],
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("custom");
  });

  it("selects the import condition when esbuild has no custom condition", async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "import.js": 'export const actual = "import";' },
        conditional,
      ),
    );
    const result = await buildFeature(
      'export { actual } from "dep@1.0.0";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("import");
  });

  it("sends esbuild's conditions to esm.sh in the URL of a build", async () => {
    const built = "https://esm.sh/dep@1.0.0?target=es2022&conditions=custom";
    serve([cdnBody(built, 'export const actual = "custom build";')]);
    const result = await buildFeature('export { actual } from "dep@1.0.0";', esmSh.options, {
      ...runnable,
      conditions: ["custom"],
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("custom build");
    expect(cdnModuleIds(result)).toEqual([built]);
  });

  it("reads the legacy entry fields in the order of mainFields", async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "source.js": 'export const actual = "source";' },
        { main: "./main.js", module: "./module.js", source: "./source.js" },
      ),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      mainFields: ["source", "module", "main"],
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("source");
  });
});

describe("resolveExtensions", () => {
  // Unclear: the plugin has its own list of extensions for a published file, which the README
  // gives: ".js", ".mjs", and ".json" for an import. It does not read `resolveExtensions`.
  // Here esbuild would try "./impl.mjs" first for a file on disk.
  it("does not change the extensions that the plugin tries for a file of a package", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'export { actual } from "./impl";',
        "impl.js": 'export const actual = "impl.js";',
      }),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      resolveExtensions: [".mjs", ".js"],
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("impl.js");
  });

  it("still applies to a relative import in a file of the user", async () => {
    await project.write({
      "main.js": 'export { actual } from "./local";',
      "local.mjs": 'export const actual = "local.mjs";',
      "local.js": 'export const actual = "local.js";',
    });
    const { actual } = await buildProject("main.js", unpkg.options, {
      resolveExtensions: [".mjs", ".js"],
    });
    expect(actual).toBe("local.mjs");
  });
});

describe("tsconfig paths and baseUrl", () => {
  const dep = () => publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const dep = 2;" });

  // esbuild applies the `paths` of tsconfig.json in its own resolver, after the plugins. The
  // plugin asks that resolver before it requests "@app/util" as a package. No route serves it.
  it("leaves a name that tsconfig `paths` maps to a local file to esbuild", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { paths: { "@app/*": ["./src/*"] } } },
      "src/main.ts":
        'import { local } from "@app/util"; import { dep } from "dep@1.0.0"; export const actual = local + dep;',
      "src/util.ts": "export const local: number = 40;",
    });
    serve(dep());
    const { result, actual } = await buildProject("src/main.ts", unpkg.options);
    expect(actual).toBe(42);
    expect(cdnModuleIds(result)).toEqual(["https://unpkg.com/dep@1.0.0/index.js"]);
  });

  // The same for a name that resolves below `baseUrl`.
  it("leaves a name that resolves below tsconfig `baseUrl` to esbuild", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { baseUrl: "./src" } },
      "src/main.ts":
        'import { local } from "lib/util"; import { dep } from "dep@1.0.0"; export const actual = local + dep;',
      "src/lib/util.ts": "export const local: number = 40;",
    });
    serve(dep());
    const { actual } = await buildProject("src/main.ts", unpkg.options);
    expect(actual).toBe(42);
  });

  // The same for the file that esbuild's `tsconfig` option names.
  it("leaves a name that the `paths` of esbuild's tsconfig option map to esbuild", async () => {
    await project.write({
      "config/tsconfig.build.json": {
        compilerOptions: { baseUrl: "..", paths: { settings: ["./src/settings.ts"] } },
      },
      "src/main.ts": 'import { local } from "settings"; export const actual = local;',
      "src/settings.ts": "export const local: number = 42;",
    });
    const { result, actual } = await buildProject("src/main.ts", unpkg.options, {
      tsconfig: "config/tsconfig.build.json",
    });
    expect(actual).toBe(42);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  it("leaves a package that the `browser` field of the project's package.json maps to a file to esbuild", async () => {
    await project.write({
      "package.json": { name: "app", browser: { "node-only": "./src/browser-shim.js" } },
      "src/main.js": 'export { actual } from "node-only";',
      "src/browser-shim.js": 'export const actual = "shim";',
    });
    const { result, actual } = await buildProject("src/main.js", unpkg.options);
    expect(actual).toBe("shim");
    expect(cdnModuleIds(result)).toEqual([]);
  });

  // README, "How imports resolve": a package in node_modules is no file of the project. The
  // plugin requests the package from the CDN, as it did before it asked esbuild's resolver.
  it("requests a package from the CDN although node_modules has it", async () => {
    await project.write({
      "src/main.js": 'export { actual } from "dep";',
      "node_modules/dep/package.json": { name: "dep", version: "0.0.1", main: "index.js" },
      "node_modules/dep/index.js": 'export const actual = "installed";',
    });
    serve([
      syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "dep@1.0.0", { "index.js": 'export const actual = "cdn";' }),
    ]);
    const { actual } = await buildProject("src/main.js", unpkg.options);
    expect(actual).toBe("cdn");
  });

  // esbuild follows a link in node_modules to the real directory. For a workspace package
  // that directory is in the project, so the package is a file of the project. With
  // `preserveSymlinks` the path stays below node_modules, and the package is an installed one.
  it.each([
    { preserveSymlinks: false, expected: "workspace source" },
    { preserveSymlinks: true, expected: "cdn" },
  ])(
    "loads a workspace package that node_modules links to from $expected with preserveSymlinks: $preserveSymlinks",
    async ({ preserveSymlinks, expected }) => {
      await project.write({
        "apps/web/main.js": 'export { actual } from "@workspace/shared";',
        "packages/shared/package.json": { name: "@workspace/shared", main: "index.js" },
        "packages/shared/index.js": 'export const actual = "workspace source";',
      });
      await mkdir(project.path("apps/web/node_modules/@workspace"), { recursive: true });
      await symlink(
        project.path("packages/shared"),
        project.path("apps/web/node_modules/@workspace/shared"),
      );
      if (preserveSymlinks) {
        serve([
          syntheticManifest(unpkg, "@workspace/shared", "latest", "1.0.0"),
          ...publishedFiles(unpkg, "@workspace/shared@1.0.0", {
            "index.js": 'export const actual = "cdn";',
          }),
        ]);
      }
      const { actual } = await buildProject("apps/web/main.js", unpkg.options, {
        preserveSymlinks,
      });
      expect(actual).toBe(expected);
    },
  );

  it("still requests a package for an import with a version beside a mapped name", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { baseUrl: "./src" } },
      "src/main.ts":
        'import { local } from "dep"; import { dep } from "dep@1.0.0"; export const actual = local + dep;',
      "src/dep.ts": "export const local: number = 40;",
    });
    serve(dep());
    const { actual } = await buildProject("src/main.ts", unpkg.options);
    expect(actual).toBe(42);
  });

  it("applies a mapped name in an injected file and in a file that another file imports", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { paths: { "@app/*": ["./src/*"] } } },
      "src/main.ts": 'export { actual } from "./feature";',
      "src/feature.ts": 'import { local } from "@app/util"; export const actual = local + shim;',
      "src/util.ts": "export const local: number = 40;",
      "src/shim.ts": 'export { two as shim } from "@app/two";',
      "src/two.ts": "export const two: number = 2;",
    });
    const { result, actual } = await buildProject("src/main.ts", unpkg.options, {
      inject: [project.path("src/shim.ts")],
    });
    expect(actual).toBe(42);
    expect(cdnModuleIds(result)).toEqual([]);
  });

  // A plugin after this one can ask esbuild's resolver about the same import, as this plugin
  // does. The two must not ask each other without end.
  it("ends when a plugin after it asks esbuild's resolver about the same import", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { paths: { "@app/*": ["./src/*"] } } },
      "src/main.ts":
        'import { local } from "@app/util"; import { dep } from "dep@1.0.0"; export const actual = local + dep;',
      "src/util.ts": "export const local: number = 40;",
    });
    serve(dep());
    const asked: string[] = [];
    const asksEsbuildToo: Plugin = {
      name: "asks-esbuild-too",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^[^.]/ }, async (args) => {
          if ((args.pluginData as { asksEsbuildToo?: boolean } | undefined)?.asksEsbuildToo) {
            return undefined;
          }
          asked.push(args.path);
          const answer = await pluginBuild.resolve(args.path, {
            kind: args.kind,
            importer: args.importer,
            namespace: args.namespace,
            resolveDir: args.resolveDir,
            pluginData: { asksEsbuildToo: true },
          });
          return answer.errors.length > 0 ? undefined : { ...answer, pluginData: undefined };
        });
      },
    };
    const result = await build({
      ...projectOptions("src/main.ts", unpkg.options),
      plugins: [CDNImports(unpkg.options), asksEsbuildToo],
    });
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(asked).toContain("@app/util");
  });

  it("requests a package that no path of tsconfig.json maps from the CDN", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { paths: { "@app/*": ["./src/*"] } } },
      "src/main.ts": 'import { dep } from "dep@1.0.0"; export const actual = dep;',
    });
    serve(dep());
    const { actual } = await buildProject("src/main.ts", unpkg.options);
    expect(actual).toBe(2);
  });

  it("leaves a mapped name to esbuild today when `exclude` lists it", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { paths: { "@app/*": ["./src/*"] } } },
      "src/main.ts": 'import { local } from "@app/util"; export const actual = local;',
      "src/util.ts": "export const local: number = 42;",
    });
    const { actual } = await buildProject("src/main.ts", {
      ...unpkg.options,
      exclude: ["@app/util"],
    });
    expect(actual).toBe(42);
  });
});

describe("nodePaths", () => {
  const files = {
    "src/main.js": 'export { actual } from "shared-lib";',
    "global/shared-lib/index.js": 'export const actual = "from nodePaths";',
  };

  // Unclear: `nodePaths` names more directories like node_modules. The plugin requests a
  // package from the CDN also when it is installed in node_modules, so it does the same here.
  // The README does not name the option.
  it("requests a package from the CDN although a nodePaths directory has it", async () => {
    await project.write(files);
    serve([
      syntheticManifest(unpkg, "shared-lib", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "shared-lib@1.0.0", {
        "index.js": 'export const actual = "from the CDN";',
      }),
    ]);
    const { actual } = await buildProject("src/main.js", unpkg.options, {
      nodePaths: [project.path("global")],
    });
    expect(actual).toBe("from the CDN");
  });

  it("loads the package from the nodePaths directory when `exclude` lists it", async () => {
    await project.write(files);
    const { actual } = await buildProject(
      "src/main.js",
      { ...unpkg.options, exclude: ["shared-lib"] },
      { nodePaths: [project.path("global")] },
    );
    expect(actual).toBe("from nodePaths");
  });
});

describe("preserveSymlinks", () => {
  // The plugin reads the range of an import from the nearest package.json above the directory
  // that esbuild gives for the importing file. For a symlink, esbuild gives the directory of
  // the real file, or with `preserveSymlinks` the directory of the link.
  it.each([
    { preserveSymlinks: false, range: "^1.0.0", version: "1.5.0" },
    { preserveSymlinks: true, range: "^2.0.0", version: "2.5.0" },
  ])(
    "reads the range from the package.json beside the real file, or beside the link with preserveSymlinks: $preserveSymlinks",
    async ({ preserveSymlinks, range, version }) => {
      await project.write({
        "app/package.json": { name: "app", dependencies: { dep: "^2.0.0" } },
        "app/main.js": 'export { actual } from "./linked.js";',
        "shared/package.json": { name: "shared", dependencies: { dep: "^1.0.0" } },
        "shared/real.js": 'export { actual } from "dep";',
      });
      await mkdir(project.path("app"), { recursive: true });
      await symlink(project.path("shared", "real.js"), project.path("app", "linked.js"));
      serve([
        syntheticManifest(unpkg, "dep", range, version),
        ...publishedFiles(unpkg, `dep@${version}`, {
          "index.js": `export const actual = ${JSON.stringify(version)};`,
        }),
      ]);
      const { actual } = await buildProject("app/main.js", unpkg.options, { preserveSymlinks });
      expect(actual).toBe(version);
    },
  );
});

describe("inject", () => {
  it.each(syntheticCdnModes)(
    "replaces a global with the export of an injected file that imports a package from $name as $mode",
    async ({ cdn, mode }) => {
      await project.write({
        "main.js": "export const actual = injectedValue + 1;",
        "shim.js": 'export { value as injectedValue } from "dep@1.0.0";',
      });
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", "export const value = 41;"));
      const { result, actual } = await buildProject("main.js", modeOptions(cdn, mode), {
        inject: [project.path("shim.js")],
      });
      expect(actual).toBe(42);
      expect(cdnModuleIds(result)).toEqual([syntheticModuleId(cdn, mode, "dep@1.0.0")]);
    },
  );

  it("requests nothing for an injected file whose export no file uses", async () => {
    await project.write({
      "main.js": "export const actual = 42;",
      "shim.js": 'export { value as injectedValue } from "dep@1.0.0";',
    });
    // esbuild still resolves and loads the import of the shim: the module could have effects.
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const value = 41;" }));
    const { result, actual } = await buildProject("main.js", unpkg.options, {
      inject: [project.path("shim.js")],
    });
    expect(actual).toBe(42);
    expect(result.outputFiles?.[0]?.text).not.toContain("41");
  });
});

describe("define, pure, and drop", () => {
  it("applies define to a CDN module before esbuild reads its imports", async () => {
    // React's entry has this form. Only the branch that `define` leaves is requested: the
    // ledger has no route for dev.js.
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": `if (process.env.NODE_ENV === "production") {
  module.exports = require("./prod.js");
} else {
  module.exports = require("./dev.js");
}`,
        "prod.js": 'exports.actual = "production";',
      }),
    );
    const result = await buildFeature(
      'export const actual = require("dep@1.0.0").actual;',
      unpkg.options,
      { ...runnable, define: { "process.env.NODE_ENV": '"production"' } },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("production");
    expect(cdnModuleIds(result)).toEqual([
      "https://unpkg.com/dep@1.0.0/index.js",
      "https://unpkg.com/dep@1.0.0/prod.js",
    ]);
  });

  it("replaces an identifier that define names in a CDN build", async () => {
    serve([
      cdnBody(
        "https://esm.sh/dep@1.0.0?target=es2022",
        'export const actual = __DEV__ ? "development" : "production";',
      ),
    ]);
    const result = await buildFeature('export { actual } from "dep@1.0.0";', esmSh.options, {
      ...runnable,
      define: { __DEV__: "false" },
      // esbuild removes the branch that `define` makes dead only when it minifies syntax.
      minifySyntax: true,
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("production");
    expect(result.outputFiles[0]?.text).not.toContain("development");
  });

  it("removes a call that `pure` names when a CDN module does not use its result", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'const unused = track("loaded"); export const actual = 42;',
      }),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      pure: ["track"],
    });
    expect(result.outputFiles[0]?.text).not.toContain("track");
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("removes console calls of a CDN module with drop", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'console.log("loaded"); export const actual = 42;',
      }),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      ...runnable,
      drop: ["console"],
    });
    expect(result.outputFiles[0]?.text).not.toContain("console");
  });
});

describe('jsx: "automatic"', () => {
  // esbuild inserts an import of "<jsxImportSource>/jsx-runtime" into the user's file. The
  // runtime and the app must use one instance of the library.
  const appSource = `
    import { instance } from "react";
    const element = <b />;
    export const actual = [element.type, element.owner === instance];
  `;
  const jsxEntry = (source: string): BuildOptions => ({
    stdin: { contents: source, loader: "jsx" },
    jsx: "automatic",
    ...runnable,
  });

  it.each(syntheticCdnModes)(
    "resolves react/jsx-runtime from $name as $mode, and it shares the React instance of the app",
    async ({ cdn, mode }) => {
      const react = "export const instance = {};";
      const runtime = (reactSpecifier: string) =>
        `import { instance } from ${JSON.stringify(reactSpecifier)};
         export const jsx = (type) => ({ type, owner: instance });
         export const jsxs = jsx;`;
      const fields = { exports: { ".": "./index.js", "./jsx-runtime": "./jsx-runtime.js" } };
      // Both imports mean react@latest, so the plugin asks once what `latest` is.
      serve([syntheticManifest(cdn, "react", "latest", "19.1.0", fields)]);
      if (mode === "published") {
        serve(
          publishedFiles(cdn, "react@19.1.0", {
            "index.js": react,
            // The published runtime imports the package by its own name.
            "jsx-runtime.js": runtime("react"),
          }),
        );
      } else {
        serve([
          cdnBody(cdn.buildUrl("react@19.1.0"), react),
          cdnBody(
            cdn.buildUrl("react@19.1.0/jsx-runtime"),
            runtime(cdn.buildImport("react@19.1.0")),
          ),
        ]);
      }
      const result = await buildFeature(appSource, modeOptions(cdn, mode), jsxEntry(appSource));
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toEqual(["b", true]);
    },
  );

  it("requests the runtime at the range that the project's package.json declares for the library", async () => {
    await project.write({
      "package.json": { name: "app", dependencies: { react: "^18.2.0" } },
      "main.jsx": "export const actual = (<b />).version;",
    });
    serve([
      syntheticManifest(unpkg, "react", "^18.2.0", "18.3.1", {
        exports: { "./jsx-runtime": "./jsx-runtime.js" },
      }),
      ...publishedFiles(unpkg, "react@18.3.1", {
        "jsx-runtime.js": 'export const jsx = () => ({ version: "18.3.1" });',
      }),
    ]);
    const { actual } = await buildProject("main.jsx", unpkg.options, { jsx: "automatic" });
    expect(actual).toBe("18.3.1");
  });

  it("requests <jsxImportSource>/jsx-runtime for jsxImportSource", async () => {
    const source = "export const actual = (<b />).from;";
    serve([
      syntheticManifest(unpkg, "preact", "latest", "10.26.9", {
        exports: { "./jsx-runtime": "./jsx-runtime/index.js" },
      }),
      ...publishedFiles(unpkg, "preact@10.26.9", {
        "jsx-runtime/index.js": 'export const jsx = () => ({ from: "preact" });',
      }),
    ]);
    const result = await buildFeature(source, unpkg.options, {
      ...jsxEntry(source),
      jsxImportSource: "preact",
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("preact");
  });

  it("requests react/jsx-dev-runtime with jsxDev", async () => {
    const source = "export const actual = (<b />).from;";
    serve([
      publishedManifest(unpkg, "react@19.1.0", {
        exports: { "./jsx-dev-runtime": "./jsx-dev-runtime.js" },
      }),
      ...publishedFiles(unpkg, "react@19.1.0", {
        "jsx-dev-runtime.js": 'export const jsxDEV = () => ({ from: "dev runtime" });',
      }),
    ]);
    const result = await buildFeature(
      source,
      { ...unpkg.options, versions: { react: "19.1.0" } },
      { ...jsxEntry(source), jsxDev: true },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("dev runtime");
  });

  it("keeps the runtime import external when `external` lists the library", async () => {
    const source = "export const element = <b />;";
    const result = await buildFeature(source, unpkg.options, {
      stdin: { contents: source, loader: "jsx" },
      jsx: "automatic",
      format: "esm",
      external: ["react"],
    });
    expect(outputImports(result)).toEqual([
      { path: "react/jsx-runtime", kind: "import-statement", external: true },
    ]);
  });
});
