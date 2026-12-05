import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { jsdelivrProvider } from "../../src/core/providers/jsdelivr-provider";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// Generated code and tables that are keyed by untrusted names: both are safe, and these tests
// pin that.
//
// - The CommonJS view of a CDN build is generated source that holds the URL of the build as a
//   JSON string.
// - The one module that the plugin generates is the constant `module.exports = {};` for a
//   `browser: false` entry (`DISABLED_MODULE_CONTENTS` in `src/core/resolve/published-package-resolver.ts`).
//   The specifier of the entry is the module path, which esbuild writes into a comment and
//   into a string of the bundle. esbuild escapes it in both places.
// - Each table that is keyed by a package name from a specifier, a `package.json`, or the
//   lockfile is a `Map`, an object without a prototype (`versions` and `packages` in
//   `src/core/options/plugin-options.ts`), or is read with `Object.hasOwn` (`readOwnRange` in
//   `src/core/packages/package-entries.ts`, `readBrowserReplacement` in `src/core/packages/package-entries.ts`,
//   `findPackageSettings` in `src/core/resolve/package-request-plan.ts`).
const serve = useCdnHttp();

const prototypeNames = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];

function servePublishedPackage(name: string, version: string, source: string, fields = {}) {
  const root = `https://unpkg.com/${name}@${version}`;
  serve([
    cdnManifest(`${root}/package.json`, { name, version, main: "./index.js", ...fields }),
    cdnBody(`${root}/index.js`, source),
  ]);
}

describe("the empty module of a browser: false entry", () => {
  it("does not let the specifier of the entry add code to the bundle", async () => {
    const lineBreak = "x\nglobalThis.injected = 'by a line break'; //";
    const commentEnd = "y*/globalThis.injected = 'by a comment end';/*";
    const quote = 'z"); globalThis.injected = "by a quote"; ("';
    const specifiers = [lineBreak, commentEnd, quote];
    servePublishedPackage(
      "dep",
      "1.0.0",
      `${specifiers.map((specifier) => `import ${JSON.stringify(specifier)};`).join("\n")}\nexport const actual = 42;`,
      { browser: Object.fromEntries(specifiers.map((specifier) => [specifier, false])) },
    );

    const result = await buildCdnCase('export { actual } from "dep";', {
      cdn: "unpkg",
      versions: { dep: "1.0.0" },
    });

    const output = result.outputFiles?.[0]?.text ?? "";
    const globals: { injected?: string; result?: { actual: unknown } } = {};
    runInNewContext(output, globals, { timeout: 1_000 });
    expect(globals.injected).toBeUndefined();
    expect(globals.result?.actual).toBe(42);
    // The three modules are in the bundle, each as the constant empty module.
    expect(Object.keys(result.metafile?.inputs ?? {})).toEqual(
      expect.arrayContaining(specifiers.map((specifier) => `cdn-imports-disabled:${specifier}`)),
    );
    expect(output.match(/module\.exports = \{\};/gu)).toHaveLength(specifiers.length);
  });
});

describe("the CommonJS view of a CDN build", () => {
  it("does not let the subpath of a require() add code to the bundle", async () => {
    // A `require()` of a shared package gets a generated module that loads the CDN build by
    // its URL (`writeCommonJsViewOfCdnBuild` in `src/core/load/shared-package-commonjs-view.ts`). The
    // URL holds the subpath of the `require()`. The view writes it as a JSON string.
    const subpath = "/x\";globalThis.injected='by a quote';(\"/y'+globalThis.injected2+'`${1}`";
    const buildUrl = jsdelivrProvider.buildPackageUrl(`dep@1.0.0${subpath}`, {}).href;
    serve([cdnBody(buildUrl, "export default { answer: 42 };")]);

    const result = await buildCdnCase(
      `const value = require(${JSON.stringify(`dep${subpath}`)}); export const actual = value;`,
      { cdn: "jsdelivr", versions: { dep: "1.0.0" }, packageJson: false },
    );

    const output = result.outputFiles?.[0]?.text ?? "";
    const globals: { injected?: string; result?: { actual: unknown } } = {};
    runInNewContext(output, globals, { timeout: 1_000 });
    expect(globals.injected).toBeUndefined();
    expect(globals.result?.actual).toEqual({ answer: 42 });
    expect(Object.keys(result.metafile?.inputs ?? {})).toContain(
      `cdn-imports-commonjs-view:${buildUrl}`,
    );
  });
});

describe("a package with the name of an Object.prototype property", () => {
  it.each(prototypeNames)("requests %s like any other package", async (name) => {
    // No pin and no `packages` entry exists. A lookup that reads the prototype would find a
    // function there: the request would then not be for `latest` on unpkg.com.
    serve([
      cdnManifest(`https://unpkg.com/${name}@latest/package.json`, {
        name,
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(`https://unpkg.com/${name}@1.0.0/index.js`, "export const actual = 42;"),
    ]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(name)};`, {
      cdn: "unpkg",
      versions: { react: "19.1.0" },
      packages: { react: { cdn: "esm" } },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("reads no range from the prototype of a dependency map, and adds no key to Object.prototype", async () => {
    // `lib` declares no dependency. Each import below must mean `latest`.
    servePublishedPackage(
      "lib",
      "1.0.0",
      `${prototypeNames.map((name) => `import ${JSON.stringify(name)};`).join("\n")}\nexport const actual = 42;`,
      // Empty maps: a lookup that reads their prototype would find a function for each name.
      { dependencies: {}, peerDependencies: {}, browser: {}, imports: {} },
    );
    for (const name of prototypeNames) {
      serve([
        cdnManifest(`https://unpkg.com/${name}@latest/package.json`, {
          name,
          version: "1.0.0",
          main: "./index.js",
        }),
        cdnBody(`https://unpkg.com/${name}@1.0.0/index.js`, ""),
      ]);
    }
    const prototypeKeysBefore = Reflect.ownKeys(Object.prototype);

    const result = await buildCdnCase('export { actual } from "lib";', {
      cdn: "unpkg",
      versions: { lib: "1.0.0" },
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(Reflect.ownKeys(Object.prototype)).toEqual(prototypeKeysBefore);
  });

  it("writes and reads a lockfile entry for a package named __proto__", async () => {
    const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-review-proto-")));
    try {
      const routes = () => [
        cdnBody("https://unpkg.com/__proto__@1.0.0/index.js", "export const actual = 42;"),
      ];
      serve([
        cdnManifest("https://unpkg.com/__proto__@latest/package.json", {
          name: "__proto__",
          version: "1.0.0",
          main: "./index.js",
        }),
        ...routes(),
      ]);
      const build = () =>
        buildCdnCaseWithWarnings(
          'export { actual } from "__proto__";',
          { cdn: "unpkg", packageJson: false, lockfile: true },
          { absWorkingDir: projectRoot },
        );

      await build();

      const text = readFileSync(join(projectRoot, "cdn-imports-lock.json"), "utf8");
      expect(text).toContain('"__proto__@latest": "1.0.0"');

      // The second build reads the entry: it requests the `package.json` of the exact version.
      serve([
        cdnManifest("https://unpkg.com/__proto__@1.0.0/package.json", {
          name: "__proto__",
          version: "1.0.0",
          main: "./index.js",
        }),
        ...routes(),
      ]);
      const second = await build();
      expect(readCdnCaseValue(second.outputFiles?.[0]?.text ?? "")).toBe(42);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
