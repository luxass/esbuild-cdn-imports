import type { BuildOptions } from "esbuild";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

import type { Options } from "../../src/index";
import { readCdnCaseValue } from "./build-cdn-case";
import {
  buildErrors,
  buildFeature,
  cdnModuleIds,
  featureBuildOptions,
  useTemporaryDirectory,
} from "./build-cdn-case";
import { cdnBody, useCdnHttp } from "./cdn-http";
import { cdnBytes, cdnMissing } from "./cdn-http";
import type { SyntheticCdn } from "./synthetic-cdn-packages";
import {
  modeOptions,
  publishedCdns,
  publishedFiles,
  publishedManifest,
  publishedPackage,
  unpkg,
} from "./synthetic-cdn-packages";
import { syntheticManifest } from "./synthetic-cdn-packages";

// TypeScript and JSX source that a package publishes, requested as published files. esbuild
// compiles each file with the loader that the plugin selects from the extension of the URL.
// The request ledger is strict: each served route must be requested exactly once.
const serve = useCdnHttp();
const project = useTemporaryDirectory("cdn-imports-typescript-");

const published = (cdn: SyntheticCdn): Options => modeOptions(cdn, "published");
const runnable: BuildOptions = { format: "iife", globalName: "result" };
// A JSX factory that needs no library: <b>ok</b> becomes the string "b:ok".
const classicJsx: BuildOptions = { jsx: "transform", jsxFactory: "h" };
const h = "const h = (tag: string, _props: unknown, child: string) => `${tag}:${child}`;";

const sourceFiles = [
  {
    file: "src/value.ts",
    body: "interface Box { value: number }\nconst box: Box = { value: 42 };\nexport const actual = box.value satisfies number;",
    expected: 42,
  },
  {
    file: "src/view.tsx",
    body: `${h}\nexport const actual: string = <b>ok</b>;`,
    expected: "b:ok",
  },
  {
    file: "src/value.mts",
    body: "export const actual: number = 42;\nexport type Unused = string;",
    expected: 42,
  },
  {
    file: "src/value.cts",
    body: "const value: number = 42;\nexport = { actual: value };",
    expected: 42,
  },
  {
    file: "src/view.jsx",
    body: "const h = (tag, _props, child) => `${tag}:${child}`;\nexport const actual = <b>ok</b>;",
    expected: "b:ok",
  },
];

describe("a source file of a published package", () => {
  const cases = publishedCdns.flatMap(({ name, cdn }) =>
    sourceFiles.map((sourceFile) => ({ name, cdn, ...sourceFile })),
  );

  it.each(cases)("compiles $file from $name", async ({ cdn, file, body, expected }) => {
    serve(publishedPackage(cdn, "pkg@1.0.0", { [file]: body }));
    const result = await buildFeature(
      `import { actual } from "pkg@1.0.0/${file}"; export { actual };`,
      published(cdn),
      { ...runnable, ...classicJsx },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(expected);
    expect(cdnModuleIds(result)).toEqual([cdn.fileUrl(`pkg@1.0.0/${file}`)]);
  });

  it("selects the TypeScript loader from the extension, whatever the content type is", async () => {
    // UNPKG serves a .ts file as video/mp2t, the type of an MPEG transport stream.
    serve([
      publishedManifest(unpkg, "pkg@1.0.0"),
      cdnBytes(
        "https://unpkg.com/pkg@1.0.0/src/value.ts",
        new TextEncoder().encode("export const actual: number = 42;"),
        "video/mp2t",
      ),
    ]);
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/value.ts";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("loads the TypeScript entry that the exports of a package name", async () => {
    serve(
      publishedPackage(
        unpkg,
        "pkg@1.0.0",
        {
          "src/index.ts":
            "export enum Level { Low = 1, High }\nexport const actual: Level = Level.High;",
        },
        { exports: { ".": "./src/index.ts" } },
      ),
    );
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(2);
  });
});

describe("imports inside TypeScript source from a CDN", () => {
  it("requests a file that is imported with its .ts extension", async () => {
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "src/index.ts": 'export { actual } from "./impl.ts";',
        "src/impl.ts": "export const actual: number = 42;",
      }),
    );
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/index.ts";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  it("requests nothing for a type-only import", async () => {
    // No route serves types.ts: esbuild removes the import before it resolves anything.
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "src/index.ts":
          'import type { Shape } from "./types.ts";\nimport { type Other } from "./types.ts";\nexport const actual: Shape | Other = 42;',
      }),
    );
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/index.ts";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // README, "How imports resolve": for an import in a TypeScript module the plugin tries
  // ".ts" and ".tsx" first, and it finds "impl.ts" for an import of "./impl.js" when
  // "impl.js" does not exist. esbuild does both for a file on disk.
  const typeScriptCases = publishedCdns.flatMap(({ name, cdn }) =>
    [
      { specifier: "./impl", file: "impl.ts", misses: [] },
      { specifier: "./impl", file: "impl.tsx", misses: ["impl.ts"] },
      { specifier: "./impl", file: "impl.js", misses: ["impl.ts", "impl.tsx"] },
      {
        specifier: "./impl",
        file: "impl/index.ts",
        misses: ["impl.ts", "impl.tsx", "impl.js", "impl.mjs", "impl.json"],
      },
      { specifier: "./impl.js", file: "impl.js", misses: [] },
      { specifier: "./impl.js", file: "impl.ts", misses: ["impl.js"] },
      { specifier: "./impl.js", file: "impl.tsx", misses: ["impl.js", "impl.ts"] },
      { specifier: "./impl.jsx", file: "impl.tsx", misses: ["impl.jsx", "impl.ts"] },
      { specifier: "./impl.mjs", file: "impl.mts", misses: ["impl.mjs"] },
      { specifier: "./impl.cjs", file: "impl.cts", misses: ["impl.cjs"] },
    ].map((probe) => ({ name, cdn, ...probe })),
  );

  it.each(typeScriptCases)(
    "finds $file for an import of $specifier in TypeScript source on $name",
    async ({ cdn, specifier, file, misses }) => {
      const leaf = file.endsWith(".cts")
        ? "export = { actual: 42 as number };"
        : "export const actual: number = 42;";
      const importLine = specifier.endsWith(".cjs")
        ? `import impl = require(${JSON.stringify(specifier)});\nexport const actual = impl.actual;`
        : `export { actual } from ${JSON.stringify(specifier)};`;
      serve([
        ...publishedPackage(cdn, "pkg@1.0.0", {
          "src/index.ts": importLine,
          // The probe requests the file, and the loader reuses the response: one request.
          [`src/${file}`]: file.endsWith(".js") ? "export const actual = 42;" : leaf,
        }),
        ...misses.map((miss) => cdnMissing(cdn.fileUrl(`pkg@1.0.0/src/${miss}`))),
      ]);
      const result = await buildFeature(
        'export { actual } from "pkg@1.0.0/src/index.ts";',
        published(cdn),
        runnable,
      );
      expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
      expect(cdnModuleIds(result)).toEqual(
        [cdn.fileUrl(`pkg@1.0.0/src/${file}`), cdn.fileUrl("pkg@1.0.0/src/index.ts")].sort(),
      );
    },
  );

  const root = "https://unpkg.com/pkg@1.0.0/src";

  it("reports the path as written when no file exists for an import of ./impl.js in TypeScript source", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "src/index.ts": 'export { actual } from "./impl.js";',
      }),
      // The probe asks for the file as written, and the loader asks again for its error.
      cdnMissing(`${root}/impl.js`),
      cdnMissing(`${root}/impl.js`),
      cdnMissing(`${root}/impl.ts`),
      cdnMissing(`${root}/impl.tsx`),
    ]);
    const errors = await buildErrors(
      buildFeature('export { actual } from "pkg@1.0.0/src/index.ts";', unpkg.options, runnable),
    );
    expect(errors).toEqual([`failed to load ${root}/impl.js: 404`]);
  });

  it("finds the TypeScript file for an import in a TypeScript module that the user imports by URL", async () => {
    // A URL import has no package.json. The rule reads the URL of the importing module.
    serve([
      cdnBody("https://example.test/src/index.ts", 'export { actual } from "./impl.js";'),
      cdnMissing("https://example.test/src/impl.js"),
      cdnBody("https://example.test/src/impl.ts", "export const actual: number = 42;"),
    ]);
    const result = await buildFeature(
      'export { actual } from "https://example.test/src/index.ts";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });

  // A JavaScript module keeps the candidates that the README gives: ".js", ".mjs", ".json".
  // So a JavaScript package costs no request more, and "./impl.js" is requested as written.
  it("tries no TypeScript file for an import of ./impl in JavaScript source", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "src/index.js": 'export { actual } from "./impl";',
      }),
      ...[".js", ".mjs", ".json", "/index.js", "/index.mjs", "/index.json", ""].map((suffix) =>
        cdnMissing(`${root}/impl${suffix}`),
      ),
    ]);
    const errors = await buildErrors(
      buildFeature('export { actual } from "pkg@1.0.0/src/index.js";', unpkg.options, runnable),
    );
    expect(errors).toEqual([`failed to load ${root}/impl: 404`]);
  });

  it("requests ./impl.js as written, with no probe, in JavaScript source", async () => {
    serve([
      ...publishedPackage(unpkg, "pkg@1.0.0", {
        "src/index.js": 'export { actual } from "./impl.js";',
      }),
      cdnMissing(`${root}/impl.js`),
    ]);
    const errors = await buildErrors(
      buildFeature('export { actual } from "pkg@1.0.0/src/index.js";', unpkg.options, runnable),
    );
    expect(errors).toEqual([`failed to load ${root}/impl.js: 404`]);
  });

  it("requests a package that TypeScript source imports at the range that its package declares", async () => {
    serve([
      ...publishedPackage(
        unpkg,
        "pkg@1.0.0",
        { "src/index.ts": 'import { base } from "dep";\nexport const actual: number = base + 2;' },
        { dependencies: { dep: "^2.1.0" } },
      ),
      syntheticManifest(unpkg, "dep", "^2.1.0", "2.3.0"),
      ...publishedFiles(unpkg, "dep@2.3.0", { "index.js": "export const base = 40;" }),
    ]);
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/index.ts";',
      unpkg.options,
      runnable,
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(42);
  });
});

describe("the user's tsconfig and TypeScript source from a CDN", () => {
  // With define semantics a class field that has no value is still a property of the object.
  const fieldModule = "export class Model { field?: string; }";
  const fieldSource = (specifier: string) =>
    `import { Model } from ${JSON.stringify(specifier)}; export const actual = "field" in new Model();`;
  const decorated = `
    const log: string[] = [];
    function mark(target: unknown, key?: unknown) { log.push(typeof key); }
    @mark class Model { @mark field = 1; }
    export const actual = [log, typeof Model];
  `;

  function projectOptions(entry: string, options: BuildOptions = {}): BuildOptions {
    return featureBuildOptions(unpkg.options, {
      absWorkingDir: project.root,
      entryPoints: [entry],
      ...runnable,
      ...options,
    });
  }

  // esbuild behaviour: esbuild applies a tsconfig.json to the files in its directory. A CDN
  // module has no directory, so the user's tsconfig.json does not apply to it. That matches
  // TypeScript: the settings of an app are not the settings that a package was written for.
  it("does not apply useDefineForClassFields of the user's tsconfig.json to a CDN module", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { useDefineForClassFields: false } },
      "local.ts": fieldModule,
      "main.ts": `
        import { Model as Local } from "./local";
        import { Model as Remote } from "pkg@1.0.0/src/model.ts";
        export const actual = ["field" in new Local(), "field" in new Remote()];
      `,
    });
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "src/model.ts": fieldModule }));
    const result = await build(projectOptions("main.ts"));
    // The local class follows the tsconfig.json. The class from the CDN has the default.
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual([false, true]);
  });

  // esbuild behaviour: `tsconfigRaw` in the build options applies to every file that esbuild
  // compiles, also to a CDN module.
  it("applies useDefineForClassFields of tsconfigRaw to a CDN module", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "src/model.ts": fieldModule }));
    const source = fieldSource("pkg@1.0.0/src/model.ts");
    const result = await buildFeature(source, unpkg.options, {
      ...runnable,
      tsconfigRaw: { compilerOptions: { useDefineForClassFields: false } },
    });
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe(false);
  });

  it("compiles a decorator of a CDN module as a standard decorator, whatever the user's tsconfig.json says", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { experimentalDecorators: true } },
      "main.ts": 'export { actual } from "pkg@1.0.0/src/model.ts";',
    });
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "src/model.ts": decorated }));
    const result = await build(projectOptions("main.ts", { target: "es2022" }));
    // A standard decorator gets a context object as its second argument.
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toEqual([
      ["object", "object"],
      "function",
    ]);
  });

  it("compiles a decorator of a CDN module as an experimental decorator with tsconfigRaw", async () => {
    serve(publishedPackage(unpkg, "pkg@1.0.0", { "src/model.ts": decorated }));
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/model.ts";',
      unpkg.options,
      {
        ...runnable,
        target: "es2022",
        tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
      },
    );
    // An experimental decorator gets the name of a field, and nothing for a class.
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toEqual([
      ["string", "undefined"],
      "function",
    ]);
  });

  it("does not apply the jsx settings of the user's tsconfig.json to a .tsx file from a CDN", async () => {
    await project.write({
      "tsconfig.json": { compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } },
      "main.ts": 'export { actual } from "pkg@1.0.0/src/view.tsx";',
    });
    // esbuild's default is the classic transform: the file needs `React` in scope. No route
    // serves preact/jsx-runtime, so the ledger rejects a request for it.
    serve(
      publishedPackage(unpkg, "pkg@1.0.0", {
        "src/view.tsx":
          "const React = { createElement: (tag: string) => `classic:${tag}` };\nexport const actual = <b />;",
      }),
    );
    const result = await build(projectOptions("main.ts"));
    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("classic:b");
  });

  it("applies esbuild's jsx option to a .jsx file from a CDN, and requests the runtime at the range of its package", async () => {
    serve([
      ...publishedPackage(
        unpkg,
        "pkg@1.0.0",
        { "src/view.jsx": "export const actual = (<b />).from;" },
        { peerDependencies: { preact: "^10.20.0" } },
      ),
      // The import that esbuild inserts is an import of the CDN module, so the range comes
      // from the package.json of that package.
      syntheticManifest(unpkg, "preact", "^10.20.0", "10.26.9", {
        exports: { "./jsx-runtime": "./jsx-runtime.js" },
      }),
      ...publishedFiles(unpkg, "preact@10.26.9", {
        "jsx-runtime.js": 'export const jsx = () => ({ from: "preact@10.26.9" });',
      }),
    ]);
    const result = await buildFeature(
      'export { actual } from "pkg@1.0.0/src/view.jsx";',
      unpkg.options,
      { ...runnable, jsx: "automatic", jsxImportSource: "preact" },
    );
    expect(readCdnCaseValue(result.outputFiles[0]?.text ?? "")).toBe("preact@10.26.9");
  });
});
