import { createRequire } from "node:module";

import type { Format } from "esbuild";
import { analyzeMetafile, build } from "esbuild";
import { describe, expect, it } from "vitest";

import { readCdnCaseValue, runnable } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  buildFeatureWithWarnings,
  cdnInput,
  cdnModuleIds,
  evaluateCommonJs,
  featureBuildOptions,
  importEsmText,
  outputText,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import {
  esmSh,
  jsdelivr,
  modeOptions,
  publishedCdns,
  publishedPackage,
  unpkg,
  published,
} from "./synthetic-cdn-packages";
import {
  syntheticCdnModes,
  syntheticCdns,
  syntheticModuleId,
  syntheticPackage,
} from "./synthetic-cdn-packages";

// esbuild's output options with CDN modules in the bundle. A test runs the bundle where it
// can run. The request ledger is strict: each served route must be requested exactly once.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-output-");
const nodeRequire = createRequire(import.meta.url);

/** Runs the one JavaScript output of a build in its format and returns its exports. */
async function runOutput(text: string, format: Format): Promise<Record<string, unknown>> {
  if (format === "esm") return importEsmText(text);
  if (format === "cjs") return evaluateCommonJs(text, nodeRequire);
  return { actual: readCdnCaseValue(text) };
}

describe("format", () => {
  const formats: Format[] = ["iife", "cjs", "esm"];
  const cases = syntheticCdnModes.flatMap(({ cdn, mode, name }) =>
    formats.map((format) => ({ cdn, mode, name, format })),
  );

  it.each(cases)("runs a $format bundle with a package from $name as $mode", async (formatCase) => {
    const { cdn, mode, format } = formatCase;
    serve(syntheticPackage(cdn, mode, "dep@1.0.0", "export const actual = 42;"));
    const result = await buildFeature(
      'export { actual } from "dep@1.0.0";',
      modeOptions(cdn, mode),
      { format, ...(format === "iife" ? { globalName: "result" } : {}) },
    );
    const exports = await runOutput(result.outputFiles[0]?.text ?? "", format);
    expect(exports.actual).toBe(42);
  });

  it("gives an IIFE bundle a dotted globalName", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "iife",
      globalName: "vendor.dep",
    });
    const context: { vendor?: { dep?: { actual?: unknown } } } = {};
    const { runInNewContext } = await import("node:vm");
    runInNewContext(result.outputFiles[0]?.text ?? "", context);
    expect(context.vendor?.dep?.actual).toBe(42);
  });

  it("wraps a CommonJS package from a CDN for an ES module bundle", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "module.exports = { actual: 42 };" }));
    const result = await buildFeature(
      'import dep from "dep@1.0.0"; export const actual = dep.actual;',
      unpkg.options,
      { format: "esm" },
    );
    expect((await importEsmText(result.outputFiles[0]?.text ?? "")).actual).toBe(42);
  });
});

describe("platform", () => {
  const entryFiles = {
    "browser.js": 'export const actual = "browser";',
    "main.js": 'export const actual = "main";',
    "module.js": 'export const actual = "module";',
  };
  const source = 'export { actual } from "dep@1.0.0";';

  // README, "How imports resolve": browser, module, then main for a browser build, and main
  // before module otherwise. esbuild itself has no main fields for the neutral platform.
  it.each([
    { platform: "browser", entry: "browser" },
    { platform: "node", entry: "main" },
    { platform: "neutral", entry: "main" },
  ] as const)(
    "selects the $entry entry of the legacy fields for platform $platform",
    async ({ platform, entry }) => {
      serve(
        publishedPackage(
          unpkg,
          "dep@1.0.0",
          { [`${entry}.js`]: entryFiles[`${entry}.js`] },
          { browser: "./browser.js", module: "./module.js", main: "./main.js" },
        ),
      );
      const result = await buildFeature(source, unpkg.options, { platform, ...runnable });
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(entry);
    },
  );

  it.each([
    { platform: "browser", entry: "browser" },
    { platform: "node", entry: "main" },
    { platform: "neutral", entry: "module" },
  ] as const)(
    "selects the $entry file of an exports map for platform $platform",
    async ({ platform, entry }) => {
      serve(
        publishedPackage(
          unpkg,
          "dep@1.0.0",
          { [`${entry}.js`]: entryFiles[`${entry}.js`] },
          { exports: { browser: "./browser.js", node: "./main.js", default: "./module.js" } },
        ),
      );
      const result = await buildFeature(source, unpkg.options, { platform, ...runnable });
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(entry);
    },
  );

  // README, the table of "mode": a Node build gets published files in auto mode. jsDelivr
  // also uses published files for the neutral platform.
  const autoCases = [
    { cdn: esmSh, platform: "browser", mode: "cdn-build" },
    { cdn: esmSh, platform: "node", mode: "published" },
    { cdn: esmSh, platform: "neutral", mode: "cdn-build" },
    { cdn: jsdelivr, platform: "browser", mode: "cdn-build" },
    { cdn: jsdelivr, platform: "node", mode: "published" },
    { cdn: jsdelivr, platform: "neutral", mode: "published" },
    { cdn: unpkg, platform: "browser", mode: "published" },
    { cdn: unpkg, platform: "node", mode: "published" },
    { cdn: unpkg, platform: "neutral", mode: "published" },
  ] as const;

  it.each(autoCases.map((autoCase) => ({ ...autoCase, name: autoCase.cdn.label })))(
    "requests $mode from $name in auto mode for platform $platform",
    async ({ cdn, platform, mode }) => {
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", "export const actual = 42;"));
      const result = await buildFeature(source, cdn.options, { platform, ...runnable });
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
      expect(cdnModuleIds(result)).toEqual([syntheticModuleId(cdn, mode, "dep@1.0.0")]);
    },
  );

  it("runs a CommonJS bundle for Node in which a CDN module requires a Node builtin", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'exports.actual = require("node:path").posix.join("a", "b");',
      }),
    );
    const result = await buildFeature(
      'export const actual = require("dep@1.0.0").actual;',
      unpkg.options,
      { platform: "node", format: "cjs" },
    );
    expect((await runOutput(result.outputFiles[0]?.text ?? "", "cjs")).actual).toBe("a/b");
  });
});

// A package with syntax of ES2020 and ES2022: a private field, a static field, optional
// chaining, nullish coalescing, object spread, and an async function.
const modernModule = `
export class Counter {
  #count = 0;
  static label = "counter";
  increment() { this.#count += 1; return this.#count; }
}
export const pick = (value) => value?.nested ?? "fallback";
export const merge = (first, second) => ({ ...first, ...second });
export async function later() { return 42; }
`;
const modernSource = `
import { Counter, later, merge, pick } from "dep@1.0.0";
const counter = new Counter();
counter.increment();
export const actual = later().then((value) => [
  counter.increment(), Counter.label, pick({}), pick({ nested: 1 }), merge({ a: 1 }, { b: 2 }), value,
]);
`;
const modernValue = [2, "counter", "fallback", 1, { a: 1, b: 2 }, 42];

describe("minify, keepNames, and mangleProps", () => {
  it.each(syntheticCdnModes)(
    "runs a minified bundle with a package from $name as $mode",
    async ({ cdn, mode }) => {
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", modernModule));
      const result = await buildFeature(modernSource, modeOptions(cdn, mode), {
        minify: true,
        ...runnable,
      });
      const output = result.outputFiles[0]?.text ?? "";
      expect(await readCdnCaseValue(output)).toEqual(modernValue);
      // Minified output has no comment with the module ID and no newline between statements.
      expect(output).not.toContain("cdn-imports:");
      expect(output.trim().split("\n")).toHaveLength(1);
    },
  );

  const namedSource = `
    import { Widget, helper } from "dep@1.0.0";
    export const actual = [Widget.name, helper.name];
  `;
  const namedModule = "export class Widget {} export function helper() {}";

  it("renames a class of a CDN module when it minifies", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": namedModule }));
    const result = await buildFeature(namedSource, unpkg.options, { minify: true, ...runnable });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).not.toEqual(["Widget", "helper"]);
  });

  it("keeps the names of a class and a function of a CDN module with keepNames", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": namedModule }));
    const result = await buildFeature(namedSource, unpkg.options, {
      minify: true,
      keepNames: true,
      ...runnable,
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toEqual(["Widget", "helper"]);
  });

  it("mangles a property in the user's file and in a CDN module to the same name", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js":
          "export const state = { count_: 41 }; export const bump = () => { state.count_ += 1; };",
      }),
    );
    const result = await buildFeature(
      'import { bump, state } from "dep@1.0.0"; bump(); export const actual = state.count_;',
      unpkg.options,
      { mangleProps: /_$/, ...runnable },
    );
    const output = result.outputFiles[0]?.text ?? "";
    expect(readCdnCaseValue(output)).toBe(42);
    expect(output).not.toContain("count_");
  });
});

describe("target and supported", () => {
  it.each(publishedCdns)(
    "lowers the modern syntax of published files from $name for target es2015",
    async ({ cdn }) => {
      serve(publishedPackage(cdn, "dep@1.0.0", { "index.js": modernModule }));
      const result = await buildFeature(modernSource, published(cdn), {
        target: "es2015",
        ...runnable,
      });
      const output = result.outputFiles[0]?.text ?? "";
      expect(output).not.toMatch(/#count|\?\?|\?\.|async function|\.\.\.first/u);
      expect(await readCdnCaseValue(output)).toEqual(modernValue);
    },
  );

  // README, "build": the target of an esm.sh build is es2022 unless `build.target` sets it.
  // esbuild's own `target` does not reach the CDN. esbuild lowers the build that it gets.
  it("requests the es2022 build from esm.sh for target es2015, and esbuild lowers it", async () => {
    const built = "https://esm.sh/dep@1.0.0?target=es2022";
    serve([cdnBody(built, modernModule)]);
    const result = await buildFeature(modernSource, esmSh.options, {
      target: "es2015",
      ...runnable,
    });
    const output = result.outputFiles[0]?.text ?? "";
    expect(cdnModuleIds(result)).toEqual([built]);
    expect(output).not.toMatch(/#count|\?\?|\?\./u);
    expect(await readCdnCaseValue(output)).toEqual(modernValue);
  });

  // esbuild behaviour: esbuild cannot lower a BigInt literal, and it warns. For a package in
  // node_modules esbuild hides such a warning. A CDN module is not in node_modules, so the
  // user sees the warnings of esbuild for the code of each package.
  it("reports esbuild's warning for syntax of a CDN module that the target cannot have", async () => {
    // The message is esbuild's own: a warning in recent versions, an error in older ones. The
    // plugin gives the same message for a CDN module as esbuild gives for the source itself.
    const options = { target: "es2015", format: "esm", logLevel: "silent", write: false } as const;
    const messagesOf = (built: Promise<{ warnings: { text: string }[] }>) =>
      built.then(
        ({ warnings }) => ({ warnings: warnings.map(({ text }) => text), errors: [] as string[] }),
        (failure: { errors: { text: string }[] }) => ({
          warnings: [] as string[],
          errors: failure.errors.map(({ text }) => text),
        }),
      );
    const alone = await messagesOf(
      build({ ...options, stdin: { contents: "export const actual = 2n;" } }),
    );
    expect(alone).not.toEqual({ warnings: [], errors: [] });

    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 2n;" }));
    const withPlugin = await messagesOf(
      buildFeatureWithWarnings('export { actual } from "dep@1.0.0";', unpkg.options, options),
    );
    expect(withPlugin).toEqual(alone);
  });

  it("fails with esbuild's error for syntax of a CDN module that esbuild cannot lower", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const errors = await buildErrors(
      build({
        stdin: { contents: 'export { actual } from "dep@1.0.0";' },
        ...featureBuildOptions(unpkg.options, { target: "es5" }),
      }),
    );
    expect(errors).toEqual([
      'Transforming const to the configured target environment ("es5") is not supported yet',
    ]);
  });

  it("lowers one feature of a CDN module that `supported` turns off", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'export const pick = (value) => value ?? "fallback";',
      }),
    );
    const result = await buildFeature(
      'import { pick } from "dep@1.0.0"; export const actual = [pick(null), pick(0)];',
      unpkg.options,
      { supported: { "nullish-coalescing": false }, ...runnable },
    );
    const output = result.outputFiles[0]?.text ?? "";
    expect(output).not.toContain("??");
    expect(readCdnCaseValue(output)).toEqual(["fallback", 0]);
  });
});

describe("sourcemap", () => {
  interface SourceMap {
    sources: string[];
    sourcesContent?: string[];
    sourceRoot?: string;
  }
  const depSource = "export const actual = 42;";
  // The entry has code of its own, so that the map names it as a source.
  const entrySource = 'import { actual } from "dep@1.0.0";\nexport const doubled = actual * 2;';

  function readSourceMap(text: string): SourceMap {
    return JSON.parse(text) as SourceMap;
  }

  // esbuild behaviour: the name of a source is the module ID with its namespace in front, as
  // in the metafile. It names no local path, and it is the same in each build.
  it.each(syntheticCdnModes)(
    "names a module from $name as $mode by its module ID in `sources`",
    async ({ cdn, mode }) => {
      serve(syntheticPackage(cdn, mode, "dep@1.0.0", depSource));
      const result = await buildFeature(entrySource, modeOptions(cdn, mode), {
        format: "esm",
        outdir: "out",
        sourcemap: "external",
      });
      const map = readSourceMap(outputText(result, "stdin.js.map"));
      const moduleId = cdnInput(syntheticModuleId(cdn, mode, "dep@1.0.0"));
      expect(map.sources).toEqual([moduleId, "<stdin>"]);
      expect(map.sourcesContent).toEqual([depSource, entrySource]);
      // "external" writes the map and no comment that names it.
      expect(outputText(result, "stdin.js")).not.toContain("sourceMappingURL");
    },
  );

  it("writes a comment that names the map file for sourcemap: linked", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depSource }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      outdir: "out",
      sourcemap: "linked",
    });
    expect(outputText(result, "stdin.js")).toMatch(/\n\/\/# sourceMappingURL=stdin\.js\.map\n$/u);
    expect(readSourceMap(outputText(result, "stdin.js.map")).sources[0]).toBe(
      cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
    );
  });

  it("puts the map with the CDN source into the output for sourcemap: inline", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depSource }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      sourcemap: "inline",
    });
    const output = result.outputFiles[0]?.text ?? "";
    const encoded = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)/u.exec(output)?.[1];
    const map = readSourceMap(Buffer.from(encoded ?? "", "base64").toString());
    expect(map.sources).toEqual([cdnInput("https://unpkg.com/dep@1.0.0/index.js"), "<stdin>"]);
    expect(map.sourcesContent?.[0]).toBe(depSource);
    expect((await importEsmText(output)).doubled).toBe(84);
  });

  it("leaves the source text out with sourcesContent: false", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depSource }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      outdir: "out",
      sourcemap: "external",
      sourcesContent: false,
    });
    const map = readSourceMap(outputText(result, "stdin.js.map"));
    expect(map.sources).toHaveLength(2);
    expect(map).not.toHaveProperty("sourcesContent");
  });

  it("writes sourceRoot beside the unchanged name of the CDN source", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depSource }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      outdir: "out",
      sourcemap: "external",
      sourceRoot: "https://sources.example.test/",
    });
    const map = readSourceMap(outputText(result, "stdin.js.map"));
    expect(map.sourceRoot).toBe("https://sources.example.test/");
    expect(map.sources[0]).toBe(cdnInput("https://unpkg.com/dep@1.0.0/index.js"));
  });

  it("gives the same map in two builds, with no local path in it", async () => {
    await project.write({ "src/app.js": entrySource });
    const buildMap = async () => {
      serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": depSource }));
      const result = await build(
        featureBuildOptions(unpkg.options, {
          absWorkingDir: project.root,
          entryPoints: ["src/app.js"],
          format: "esm",
          outdir: "out",
          sourcemap: "external",
        }),
      );
      serve.verify();
      return outputText(result, "app.js.map");
    };
    const first = await buildMap();
    expect(await buildMap()).toBe(first);
    // The user's file is relative to the output directory. The CDN module has its URL.
    expect(readSourceMap(first).sources).toEqual([
      cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
      "../src/app.js",
    ]);
    expect(first).not.toContain(project.root);
  });

  // esbuild behaviour: esbuild reads the map that a "sourceMappingURL" comment names only for
  // a file on disk. The plugin does not request "index.js.map" either. So the map of the
  // bundle shows the file that the CDN serves, and not the sources that it was compiled from.
  it("does not request the map that a comment in a CDN module names", async () => {
    const body = `${depSource}\n//# sourceMappingURL=index.js.map`;
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": body }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      outdir: "out",
      sourcemap: "external",
    });
    const map = readSourceMap(outputText(result, "stdin.js.map"));
    expect(map.sources[0]).toBe(cdnInput("https://unpkg.com/dep@1.0.0/index.js"));
    expect(map.sourcesContent?.[0]).toBe(body);
  });

  // esbuild behaviour: esbuild does read a map that is inline in the module. The source name
  // of that map then replaces the URL: it is the path that the package author had on disk.
  it("uses the sources of a map that is inline in a CDN module", async () => {
    const inner = {
      version: 3,
      sources: ["../src/original.ts"],
      sourcesContent: ["export const actual: number = 42;"],
      names: [],
      mappings: "AAAA",
    };
    const comment = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(inner)).toString("base64")}`;
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": `${depSource}\n${comment}` }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      outdir: "out",
      sourcemap: "external",
    });
    const map = readSourceMap(outputText(result, "stdin.js.map"));
    expect(map.sources).toEqual(["../src/original.ts", "<stdin>"]);
    expect(map.sourcesContent?.[0]).toBe("export const actual: number = 42;");
  });
});

describe("metafile", () => {
  it("lists a CDN module under its module ID, with the import that asked for it", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'export { actual } from "./value.js";',
        "value.js": "export const actual = 42;",
      }),
    );
    const { metafile } = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
    });
    const index = cdnInput("https://unpkg.com/dep@1.0.0/index.js");
    const value = cdnInput("https://unpkg.com/dep@1.0.0/value.js");
    expect(Object.keys(metafile.inputs).sort()).toEqual([index, value, "<stdin>"].sort());
    expect(metafile.inputs["<stdin>"]?.imports).toEqual([
      { path: index, kind: "import-statement", original: "dep@1.0.0" },
    ]);
    expect(metafile.inputs[index]).toEqual({
      bytes: 'export { actual } from "./value.js";'.length,
      imports: [{ path: value, kind: "import-statement", original: "./value.js" }],
      format: "esm",
    });
  });

  it("marks an import that stays in the bundle with `external`", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js":
          'import { readFileSync } from "node:fs"; import peer from "peer"; export const actual = [readFileSync, peer];',
      }),
    );
    const { metafile } = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
      platform: "node",
      external: ["peer"],
    });
    const index = cdnInput("https://unpkg.com/dep@1.0.0/index.js");
    expect(metafile.inputs[index]?.imports).toEqual([
      { path: "node:fs", kind: "import-statement", external: true },
      { path: "peer", kind: "import-statement", external: true },
    ]);
    expect(Object.values(metafile.outputs)[0]?.imports).toEqual([
      { path: "node:fs", kind: "import-statement", external: true },
      { path: "peer", kind: "import-statement", external: true },
    ]);
  });

  it("names the module ID in esbuild's analysis of the metafile", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const { metafile } = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
      outdir: "out",
    });
    expect(await analyzeMetafile(metafile)).toContain(
      cdnInput("https://unpkg.com/dep@1.0.0/index.js"),
    );
  });
});

describe("legalComments, banner, and footer", () => {
  const licensed = "/*! dep v1.0.0 | MIT License */\nexport const actual = 42;";
  const entrySource = 'export { actual } from "dep@1.0.0";';
  const comment = "/*! dep v1.0.0 | MIT License */";

  it("moves the legal comment of a CDN module to the end of the bundle by default", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": licensed }));
    const result = await buildFeature(entrySource, unpkg.options, { format: "esm" });
    expect(result.outputFiles[0]?.text.trimEnd().endsWith(comment)).toBe(true);
  });

  it("keeps the legal comment in its place for legalComments: inline", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": licensed }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      legalComments: "inline",
    });
    const output = result.outputFiles[0]?.text ?? "";
    expect(output.indexOf(comment)).toBeLessThan(output.indexOf("var actual"));
  });

  it("removes the legal comment for legalComments: none", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": licensed }));
    const result = await buildFeature(entrySource, unpkg.options, {
      format: "esm",
      legalComments: "none",
    });
    expect(result.outputFiles[0]?.text).not.toContain("MIT License");
  });

  it.each(["linked", "external"] as const)(
    "writes the legal comment to a .LEGAL.txt file for legalComments: %s",
    async (legalComments) => {
      serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": licensed }));
      const result = await buildFeature(entrySource, unpkg.options, {
        format: "esm",
        outdir: "out",
        legalComments,
      });
      expect(outputText(result, "stdin.js.LEGAL.txt").trim()).toBe(comment);
      const output = outputText(result, "stdin.js");
      expect(output).not.toContain("MIT License");
      expect(output.includes("stdin.js.LEGAL.txt")).toBe(legalComments === "linked");
    },
  );

  it("puts the banner in front of the CDN code and the footer after it", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "index.js": "export const actual = 42;" }));
    const result = await buildFeature(entrySource, unpkg.options, {
      ...runnable,
      banner: { js: "/* banner */ var started = true;" },
      footer: { js: "/* footer */" },
    });
    const output = result.outputFiles[0]?.text ?? "";
    expect(output.startsWith("/* banner */ var started = true;")).toBe(true);
    expect(output.trimEnd().endsWith("/* footer */")).toBe(true);
    expect(readCdnCaseValue(output)).toBe(42);
  });

  it("puts the CSS banner in front of a stylesheet from a CDN", async () => {
    serve(publishedPackage(unpkg, "dep@1.0.0", { "style.css": ".fixture { color: red; }" }));
    const source = '@import "dep@1.0.0/style.css";';
    const result = await buildFeature(source, unpkg.options, {
      stdin: { contents: source, loader: "css" },
      outdir: "out",
      banner: { css: "/* banner */" },
    });
    expect(outputText(result, "stdin.css").startsWith("/* banner */")).toBe(true);
  });
});

describe("treeShaking and the sideEffects field of a package", () => {
  const effect = "globalThis.loaded = (globalThis.loaded ?? 0) + 1;";
  const unusedImport = 'import { unused } from "dep@1.0.0"; export const actual = "app";';

  it("removes an unused export of a CDN module", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'export const actual = 42; export const unused = "never in the bundle";',
      }),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
    });
    expect(result.outputFiles[0]?.text).not.toContain("never in the bundle");
  });

  it("keeps the code of a module with side effects whose exports are unused", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", { "index.js": `${effect} export const unused = 1;` }),
    );
    const result = await buildFeature(unusedImport, unpkg.options, { format: "esm" });
    expect(result.outputFiles[0]?.text).toContain("globalThis.loaded");
  });

  // The plugin passes the `sideEffects` field of a published package.json on to esbuild in
  // each resolve result. Without it, esbuild keeps every module of the package that has a
  // top-level statement with an effect.
  it.each(publishedCdns)(
    'removes a module of a package with "sideEffects": false whose exports are unused, on $name',
    async ({ cdn }) => {
      serve(
        publishedPackage(
          cdn,
          "dep@1.0.0",
          { "index.js": `${effect} export const unused = 1;` },
          { main: "./index.js", sideEffects: false },
        ),
      );
      const result = await buildFeature(unusedImport, published(cdn), { format: "esm" });
      expect(result.outputFiles[0]?.text).not.toContain("globalThis.loaded");
    },
  );

  // The same for a file that the entry of the package imports by a relative path.
  it('removes an unused file of a package with "sideEffects": false', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        {
          "index.js": 'export { used } from "./used.js"; export { unused } from "./unused.js";',
          "used.js": "export const used = 42;",
          "unused.js": `${effect} export const unused = 1;`,
        },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeature(
      'export { used as actual } from "dep@1.0.0";',
      unpkg.options,
      { format: "esm" },
    );
    expect(result.outputFiles[0]?.text).not.toContain("globalThis.loaded");
  });

  // An array names the files that have side effects.
  it("keeps only the files that a sideEffects array names", async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        {
          "polyfill.js": "globalThis.polyfilled = true;",
          "unused.js": `${effect} export const unused = 1;`,
        },
        { main: "./index.js", sideEffects: ["./polyfill.js"] },
      ),
    );
    const result = await buildFeature(
      `import "dep@1.0.0/polyfill.js";
       import { unused } from "dep@1.0.0/unused.js";
       export const actual = "app";`,
      unpkg.options,
      { format: "esm" },
    );
    const output = result.outputFiles[0]?.text ?? "";
    expect(output).toContain("globalThis.polyfilled");
    expect(output).not.toContain("globalThis.loaded");
  });

  // esbuild behaviour: esbuild removes such an import, as for a package on disk, and reports
  // the warning "ignored-bare-import".
  it('removes import "dep" of a package with "sideEffects": false and warns', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "index.js": effect },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeatureWithWarnings(
      'import "dep@1.0.0"; export const actual = "app";',
      unpkg.options,
      { format: "esm" },
    );
    expect(result.outputFiles[0]?.text).not.toContain("globalThis.loaded");
    expect(result.warnings.map(({ id }) => id)).toEqual(["ignored-bare-import"]);
  });

  // esbuild's own rules for a list entry: "*" stays in one directory, "**" crosses
  // directories, and an entry with no slash matches a file in any directory.
  it("matches the entries of a sideEffects array as globs, for each file of the package", async () => {
    const mark = (name: string) => `globalThis.kept = [...(globalThis.kept ?? []), "${name}"];`;
    const files = [
      "polyfills/first.js",
      "polyfills/deep/second.js",
      "setup/any/depth/third.js",
      "lib/register.js",
      "lib/plain.js",
      "plain.js",
    ];
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        Object.fromEntries(files.map((file) => [file, `${mark(file)} export const unused = 1;`])),
        {
          main: "./plain.js",
          sideEffects: ["./polyfills/*.js", "setup/**/*.js", "register.js"],
        },
      ),
    );
    const result = await buildFeature(
      `${files.map((file, index) => `import { unused as unused${index} } from "dep@1.0.0/${file}";`).join("\n")}
       export const actual = globalThis.kept;`,
      unpkg.options,
      { format: "iife", globalName: "result" },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toEqual([
      "polyfills/first.js",
      "setup/any/depth/third.js",
      "lib/register.js",
    ]);
  });

  it.each([
    { name: "true", sideEffects: true },
    { name: "a string, which is no valid value", sideEffects: "./index.js" },
    { name: "an array that names the file", sideEffects: ["./index.js"] },
  ])("keeps a module with side effects for sideEffects: $name", async ({ sideEffects }) => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "index.js": `${effect} export const unused = 1;` },
        { main: "./index.js", sideEffects },
      ),
    );
    const result = await buildFeature(unusedImport, unpkg.options, { format: "esm" });
    expect(result.outputFiles[0]?.text).toContain("globalThis.loaded");
  });

  it('removes the entry that the exports of a package with "sideEffects": false name', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "dist/entry.mjs": `${effect} export const unused = 1;` },
        { exports: { ".": "./dist/entry.mjs" }, sideEffects: false },
      ),
    );
    const result = await buildFeature(unusedImport, unpkg.options, { format: "esm" });
    expect(result.outputFiles[0]?.text).not.toContain("globalThis.loaded");
  });

  it("removes a file that the plugin finds for an import with no extension", async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        {
          "index.js": 'export { used } from "./used"; export { unused } from "./unused";',
          "used.js": "export const used = 42;",
          "unused.js": `${effect} export const unused = 1;`,
        },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeature(
      'export { used as actual } from "dep@1.0.0";',
      unpkg.options,
      {
        format: "esm",
      },
    );
    expect(result.outputFiles[0]?.text).not.toContain("globalThis.loaded");
  });

  it('keeps a module of a package with "sideEffects": false when an export of it is in use', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "index.js": `${effect} export const actual = 42;` },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
    });
    expect(result.outputFiles[0]?.text).toContain("globalThis.loaded");
  });

  // The field is for scripts. An import of a stylesheet is there for its effect, so the plugin
  // passes no `sideEffects` for it, and the stylesheet stays in the output.
  it('keeps the stylesheet of a package with "sideEffects": false', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "style.css": ".fixture { color: red; }" },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeature('import "dep@1.0.0/style.css";', unpkg.options, {
      format: "esm",
      outdir: "out",
    });
    expect(outputText(result, "stdin.css")).toContain(".fixture");
  });

  it('keeps a require() of a package with "sideEffects": false', async () => {
    serve(
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "index.js": `${effect} exports.actual = 42;` },
        { main: "./index.js", sideEffects: false },
      ),
    );
    const result = await buildFeature(
      'export const actual = require("dep@1.0.0").actual;',
      { ...unpkg.options, mode: "published" },
      { format: "iife", globalName: "result" },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // esbuild behaviour: esbuild hides this warning for an import inside a package in
  // node_modules. A CDN module is not there, so the build reports it for an import that a
  // package has of one of its own files. `logOverride` turns it off.
  it("reports ignored-bare-import for an import inside a package, and logOverride silences it", async () => {
    const routes = () =>
      publishedPackage(
        unpkg,
        "dep@1.0.0",
        { "index.js": 'import "./setup.js"; export const actual = 42;', "setup.js": effect },
        { main: "./index.js", sideEffects: false },
      );
    const source = 'export { actual } from "dep@1.0.0";';
    serve(routes());
    const reported = await buildFeatureWithWarnings(source, unpkg.options, { format: "esm" });
    expect(reported.warnings.map(({ id, location }) => [id, location?.file])).toEqual([
      ["ignored-bare-import", cdnInput("https://unpkg.com/dep@1.0.0/index.js")],
    ]);
    expect(reported.outputFiles[0]?.text).not.toContain("globalThis.loaded");
    serve.verify();

    serve(routes());
    const silenced = await buildFeatureWithWarnings(source, unpkg.options, {
      format: "esm",
      logOverride: { "ignored-bare-import": "silent" },
    });
    expect(silenced.warnings).toEqual([]);
  });

  it("keeps a module with side effects when the package has no sideEffects field, with treeShaking: true", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", { "index.js": `${effect} export const unused = 1;` }),
    );
    const result = await buildFeature(unusedImport, unpkg.options, {
      format: "esm",
      treeShaking: true,
    });
    expect(result.outputFiles[0]?.text).toContain("globalThis.loaded");
  });

  it("keeps an unused export of a CDN module with treeShaking: false", async () => {
    serve(
      publishedPackage(unpkg, "dep@1.0.0", {
        "index.js": 'export const actual = 42; export const unused = "kept without tree shaking";',
      }),
    );
    const result = await buildFeature('export { actual } from "dep@1.0.0";', unpkg.options, {
      format: "esm",
      treeShaking: false,
    });
    expect(result.outputFiles[0]?.text).toContain("kept without tree shaking");
  });

  // A CDN build is one module, and its URL names no package.json. esbuild gets no
  // `sideEffects` for it, on any CDN. No route serves a package.json, so the ledger fails the
  // test if the plugin requests one to read the field.
  it.each(syntheticCdns.map((cdn) => ({ name: cdn.label, cdn })))(
    "keeps the side effects of a CDN build from $name, which has no package.json",
    async ({ cdn }) => {
      serve([cdnBody(cdn.buildUrl("dep@1.0.0"), `${effect} export const unused = 1;`)]);
      const result = await buildFeature(unusedImport, modeOptions(cdn, "cdn-build"), {
        format: "esm",
      });
      expect(result.outputFiles[0]?.text).toContain("globalThis.loaded");
    },
  );
});
