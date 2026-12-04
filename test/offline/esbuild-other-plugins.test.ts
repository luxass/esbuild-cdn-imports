import type { BuildOptions, OnResolveArgs, Plugin } from "esbuild";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options, PackageResolveRequest } from "../../src/index";
import { CDNImports } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import { useCdnHttp } from "./cdn-http";
import {
  cdnInput,
  cdnInputUrls,
  publishedFiles,
  publishedPackage,
  unpkg,
  useTemporaryDirectory,
} from "./esbuild-feature-fixtures";
import { syntheticManifest } from "./synthetic-cdn-packages";

// The plugin beside other esbuild plugins. esbuild asks the `onResolve` hooks in the order of
// the `plugins` list and takes the first answer. The plugin has a hook for every path, so a
// plugin after it gets only what it leaves: relative paths, names that `exclude` lists, and a
// name that the plugin's question to esbuild's resolver maps to a file of the project. The
// request ledger is strict: a request for a package that another plugin answers fails the
// test.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-plugins-");

const runnable: BuildOptions = { format: "iife", globalName: "result" };

function buildWithPlugins(source: string, plugins: Plugin[], options: BuildOptions = {}) {
  return build({
    stdin: { contents: source },
    bundle: true,
    logLevel: "silent",
    metafile: true,
    write: false,
    plugins,
    ...runnable,
    ...options,
  });
}

function valueOf(result: Awaited<ReturnType<typeof buildWithPlugins>>): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

// esbuild compiles the filter of a hook with Go, whose regular expressions have no "u" flag.

/** A plugin that answers `dep` with a module of its own, and counts what it is asked. */
function stubPlugin(asked: string[]): Plugin {
  return {
    name: "stub-dep",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^dep$/ }, (args) => {
        asked.push(args.path);
        return { path: args.path, namespace: "stub" };
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        contents: 'export const actual = "stub";',
      }));
    },
  };
}

describe("the order of onResolve hooks", () => {
  it("lets a plugin in front of it answer for a package: the plugin requests nothing", async () => {
    const asked: string[] = [];
    const result = await buildWithPlugins('export { actual } from "dep";', [
      stubPlugin(asked),
      CDNImports(unpkg.options),
    ]);
    expect(valueOf(result)).toBe("stub");
    expect(asked).toEqual(["dep"]);
  });

  it("answers for a package itself when the other plugin comes after it", async () => {
    const asked: string[] = [];
    serve([
      syntheticManifest(unpkg, "dep", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "dep@1.0.0", { "index.js": 'export const actual = "cdn";' }),
    ]);
    const result = await buildWithPlugins('export { actual } from "dep";', [
      CDNImports(unpkg.options),
      stubPlugin(asked),
    ]);
    expect(valueOf(result)).toBe("cdn");
    expect(asked).toEqual([]);
  });

  it("lets a plugin after it answer for a package that `exclude` lists", async () => {
    const asked: string[] = [];
    const result = await buildWithPlugins('export { actual } from "dep";', [
      CDNImports({ ...unpkg.options, exclude: ["dep"] }),
      stubPlugin(asked),
    ]);
    expect(valueOf(result)).toBe("stub");
  });

  it("lets a plugin in front of it answer for an import inside a CDN module", async () => {
    const asked: string[] = [];
    serve(publishedPackage(unpkg, "lib@1.0.0", { "index.js": 'export { actual } from "dep";' }));
    const result = await buildWithPlugins('export { actual } from "lib@1.0.0";', [
      stubPlugin(asked),
      CDNImports(unpkg.options),
    ]);
    expect(valueOf(result)).toBe("stub");
    expect(asked).toEqual(["dep"]);
  });

  it("answers a build.resolve() call of another plugin for a package name", async () => {
    let resolved: { path: string; namespace: string } | undefined;
    const asker: Plugin = {
      name: "ask-for-dep",
      setup(pluginBuild) {
        pluginBuild.onStart(async () => {
          const { path, namespace } = await pluginBuild.resolve("dep@1.0.0", {
            kind: "import-statement",
            resolveDir: project.root,
          });
          resolved = { path, namespace };
        });
      },
    };
    // The plugin reads the manifest to select the entry. Nothing loads the entry.
    serve(publishedPackage(unpkg, "dep@1.0.0", {}));
    await buildWithPlugins("export const actual = 42;", [CDNImports(unpkg.options), asker]);
    expect(resolved).toEqual({
      path: "https://unpkg.com/dep@1.0.0/index.js",
      namespace: "cdn-imports",
    });
  });
});

describe("a virtual module of another plugin", () => {
  /** A plugin whose module `virtual:config` has the given source, in the namespace "virtual". */
  function virtualPlugin(contents: string, resolveDir?: string): Plugin {
    return {
      name: "virtual-config",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^virtual:/ }, (args) => ({
          path: args.path,
          namespace: "virtual",
        }));
        pluginBuild.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
          contents,
          resolveDir,
        }));
      },
    };
  }
  const entry = 'export { actual } from "virtual:config";';
  const depRoutes = (requested: string, version: string) => [
    syntheticManifest(unpkg, "dep", requested, version),
    ...publishedFiles(unpkg, `dep@${version}`, {
      "index.js": `export const actual = ${JSON.stringify(version)};`,
    }),
  ];

  const virtualImports = [
    {
      path: cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
      kind: "import-statement",
      original: "dep",
    },
  ];

  it("resolves a package that the virtual module imports, with the other plugin before it", async () => {
    serve(depRoutes("latest", "1.0.0"));
    const result = await buildWithPlugins(entry, [
      virtualPlugin('export { actual } from "dep";'),
      CDNImports(unpkg.options),
    ]);
    expect(result.warnings).toEqual([]);
    expect(valueOf(result)).toBe("1.0.0");
    expect(result.metafile?.inputs["virtual:virtual:config"]?.imports).toEqual(virtualImports);
  });

  // README, "Other plugins": the plugin answers for every import that is no relative path
  // before a plugin that comes after it. A name with a scheme is a module of the runtime to it,
  // which stays external. The other plugin never loads its module.
  it("keeps the virtual module external when the other plugin comes after it", async () => {
    const result = await buildWithPlugins(
      entry,
      [CDNImports(unpkg.options), virtualPlugin('export { actual } from "dep";')],
      { format: "esm", globalName: undefined },
    );
    expect(result.warnings.map(({ text }) => text)).toEqual([
      expect.stringContaining('"virtual:config" is provided by the runtime'),
    ]);
    expect(Object.values(result.metafile?.outputs ?? {})[0]?.imports).toEqual([
      { path: "virtual:config", kind: "import-statement", external: true },
    ]);
  });

  it("lets the other plugin after it load the virtual module when `exclude` lists the name", async () => {
    serve(depRoutes("latest", "1.0.0"));
    const result = await buildWithPlugins(entry, [
      CDNImports({ ...unpkg.options, exclude: ["virtual:config"] }),
      virtualPlugin('export { actual } from "dep";'),
    ]);
    expect(result.warnings).toEqual([]);
    expect(valueOf(result)).toBe("1.0.0");
    expect(result.metafile?.inputs["virtual:virtual:config"]?.imports).toEqual(virtualImports);
  });

  it("tells the resolvePackage hook the virtual module as a file of the user", async () => {
    const requests: PackageResolveRequest[] = [];
    const options: Options = {
      ...unpkg.options,
      resolvePackage(request) {
        requests.push(request);
        return undefined;
      },
    };
    serve(depRoutes("latest", "1.0.0"));
    await buildWithPlugins(entry, [
      virtualPlugin('export { actual } from "dep";'),
      CDNImports(options),
    ]);
    expect(requests.map(({ name, importer }) => [name, importer])).toEqual([
      ["dep", { type: "user-file", path: "virtual:config" }],
    ]);
  });

  // The module has no directory, so the plugin finds no package.json for it: `latest`.
  it("reads the range of the project's package.json when the virtual module has a resolveDir", async () => {
    await project.write({ "package.json": { name: "app", dependencies: { dep: "^1.2.0" } } });
    serve(depRoutes("^1.2.0", "1.4.0"));
    const result = await buildWithPlugins(entry, [
      virtualPlugin('export { actual } from "dep";', project.root),
      CDNImports(unpkg.options),
    ]);
    expect(valueOf(result)).toBe("1.4.0");
  });

  // esbuild behaviour: the plugin leaves a relative import to esbuild, and esbuild has no
  // directory for a module of another namespace unless its plugin gives a `resolveDir`.
  it("leaves a relative import of the virtual module to esbuild", async () => {
    await project.write({ "local.js": 'export const actual = "local";' });
    const result = await buildWithPlugins(entry, [
      virtualPlugin('export { actual } from "./local.js";', project.root),
      CDNImports(unpkg.options),
    ]);
    expect(valueOf(result)).toBe("local");
  });

  // The plugin asks esbuild's resolver whether a name is a file of the project, and esbuild
  // hands that question to the plugins after this one. An answer that is a file on disk wins.
  it("uses the answer of a plugin after it that maps a package-like name to a file on disk", async () => {
    await project.write({
      "main.js": 'export { actual } from "app-config";',
      "config/app.js": 'export const actual = "config file";',
    });
    const mapsNameToFile: Plugin = {
      name: "maps-name-to-file",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^app-config$/ }, () => ({
          path: project.path("config", "app.js"),
        }));
      },
    };
    const result = await buildWithPlugins("", [CDNImports(unpkg.options), mapsNameToFile], {
      stdin: undefined,
      absWorkingDir: project.root,
      entryPoints: ["main.js"],
    });
    expect(valueOf(result)).toBe("config file");
    expect(cdnInputUrls(result)).toEqual([]);
  });

  it("answers for a virtual module with a package-like name when it comes first", async () => {
    // "app-config" could be a package. The plugin is first, so it requests the name from
    // the CDN, and the plugin that owns the name is not asked.
    const asked: OnResolveArgs[] = [];
    const owner: Plugin = {
      name: "app-config",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^app-config$/ }, (args) => {
          asked.push(args);
          return { path: args.path, namespace: "virtual" };
        });
      },
    };
    serve([
      syntheticManifest(unpkg, "app-config", "latest", "1.0.0"),
      ...publishedFiles(unpkg, "app-config@1.0.0", { "index.js": 'export const actual = "npm";' }),
    ]);
    const result = await buildWithPlugins('export { actual } from "app-config";', [
      CDNImports(unpkg.options),
      owner,
    ]);
    expect(valueOf(result)).toBe("npm");
    expect(asked).toEqual([]);
  });
});

describe("a plugin that compiles a file type to JavaScript", () => {
  /** A stand-in for a .vue plugin: the script of the file is between <script> tags. */
  const singleFileComponents: Plugin = {
    name: "single-file-components",
    setup(pluginBuild) {
      pluginBuild.onLoad({ filter: /\.vue$/ }, async (args) => {
        const { readFile } = await import("node:fs/promises");
        const source = await readFile(args.path, "utf8");
        const script = /<script>([\s\S]*)<\/script>/u.exec(source)?.[1] ?? "";
        return { contents: script, loader: "js" };
      });
    },
  };

  it.each(["before", "after"] as const)(
    "resolves the package imports of the compiled file from the CDN, with that plugin %s it",
    async (position) => {
      await project.write({
        "package.json": { name: "app", dependencies: { vue: "^3.5.0" } },
        "main.js": 'export { actual } from "./App.vue";',
        "App.vue":
          '<template><b/></template>\n<script>import { version } from "vue"; export const actual = version;</script>',
      });
      // The compiled file is a file of the user, so the project's range applies to its import.
      serve([
        syntheticManifest(unpkg, "vue", "^3.5.0", "3.5.13"),
        ...publishedFiles(unpkg, "vue@3.5.13", { "index.js": 'export const version = "3.5.13";' }),
      ]);
      const cdn = CDNImports(unpkg.options);
      const result = await buildWithPlugins(
        "",
        position === "before" ? [singleFileComponents, cdn] : [cdn, singleFileComponents],
        { stdin: undefined, absWorkingDir: project.root, entryPoints: ["main.js"] },
      );
      expect(valueOf(result)).toBe("3.5.13");
      expect(cdnInputUrls(result)).toEqual(["https://unpkg.com/vue@3.5.13/index.js"]);
    },
  );

  it("lets another plugin load a file type of a CDN package when it has a hook for the namespace", async () => {
    // The other plugin is first and has an onLoad hook for ".vue" in the plugin's namespace.
    // esbuild takes the first onLoad answer, so the plugin does not download the file itself.
    const remoteComponents: Plugin = {
      name: "remote-components",
      setup(pluginBuild) {
        pluginBuild.onLoad({ filter: /\.vue$/, namespace: "cdn-imports" }, (args) => ({
          contents: `export const actual = ${JSON.stringify(args.path)};`,
        }));
      },
    };
    serve(publishedPackage(unpkg, "ui@1.0.0", {}));
    const result = await buildWithPlugins('export { actual } from "ui@1.0.0/Button.vue";', [
      remoteComponents,
      CDNImports(unpkg.options),
    ]);
    expect(valueOf(result)).toBe("https://unpkg.com/ui@1.0.0/Button.vue");
  });
});
