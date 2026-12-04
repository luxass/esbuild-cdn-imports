import type { BuildOptions, BuildResult } from "esbuild";
import { describe, expect, it } from "vitest";

import type { CdnName, Options, PackageMode } from "../../src/index";
import { SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE } from "../../src/shared-package-commonjs-view";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// The request ledger is strict: each served route must be requested exactly once, and a
// request for anything else fails the test. So a case proves the plan by the URLs it serves.
const serve = useCdnHttp();

const esm = "https://esm.sh";
const npm = "https://cdn.jsdelivr.net/npm";
const unpkg = "https://unpkg.com";
const unpkgEsm = "https://esm.unpkg.com";
const publishedBase: Record<CdnName, string> = { esm, jsdelivr: npm, unpkg };

function cdnInputs(result: BuildResult): string[] {
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith("cdn-imports:"))
    .map((input) => input.slice("cdn-imports:".length))
    .sort();
}

/** The CDN builds that the bundle holds a CommonJS view of, for a require() of a shared package. */
function commonJsViewInputs(result: BuildResult): string[] {
  const prefix = `${SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE}:`;
  return Object.keys(result.metafile?.inputs ?? {})
    .filter((input) => input.startsWith(prefix))
    .map((input) => input.slice(prefix.length))
    .sort();
}

function valueOf(result: BuildResult): unknown {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

describe("the mode table", () => {
  type Platform = "browser" | "node";
  /** `css-import` is `@import` in a stylesheet; `asset` is a JavaScript import of `pkg/style.css`. */
  type ImportKind = "import" | "require" | "css-import" | "asset";
  interface TableCase {
    cdn: CdnName;
    mode: PackageMode;
    platform: Platform;
    conditions: string[] | undefined;
    kind: ImportKind;
  }
  type Outcome = "build" | "files";

  // The table from the design, cell by cell, for an import in a browser build. "build" is a
  // CDN build, "files" is published files.
  const MODE_TABLE: Record<CdnName, Record<PackageMode, (testCase: TableCase) => Outcome>> = {
    esm: {
      auto: () => "build",
      "cdn-build": () => "build",
      published: () => "files",
    },
    jsdelivr: {
      // "/+esm" is a build of JavaScript and accepts no settings.
      auto: ({ conditions, kind }) =>
        conditions === undefined && kind === "import" ? "build" : "files",
      "cdn-build": ({ kind }) => (kind === "import" ? "build" : "files"),
      published: () => "files",
    },
    unpkg: {
      auto: () => "files",
      "cdn-build": () => "build",
      published: () => "files",
    },
  };

  /** The rule that holds for every CDN comes first, then the table. */
  function expectedOutcome(testCase: TableCase): Outcome {
    // A CDN build is made for browsers, so auto mode never selects one for a Node build.
    if (testCase.mode === "auto" && testCase.platform === "node") return "files";
    // A build is an ES module, so a require() of it would not give the CommonJS value. The pin
    // makes the package shared, so its require() follows the cell of an import: a CommonJS
    // view of the build, or published files. A require() of a package that is not shared gets
    // published files in every cell: test/offline/shared-package-commonjs-view.test.ts.
    const kind = testCase.kind === "require" ? "import" : testCase.kind;
    return MODE_TABLE[testCase.cdn][testCase.mode]({ ...testCase, kind });
  }

  const cdns: CdnName[] = ["esm", "jsdelivr", "unpkg"];
  const modes: PackageMode[] = ["auto", "cdn-build", "published"];
  const platforms: Platform[] = ["browser", "node"];
  const conditionSets = [undefined, ["custom"]];
  const kinds: ImportKind[] = ["import", "require", "css-import", "asset"];
  const tableCases: TableCase[] = cdns.flatMap((cdn) =>
    modes.flatMap((mode) =>
      platforms.flatMap((platform) =>
        conditionSets.flatMap((conditions) =>
          kinds.map((kind) => ({ cdn, mode, platform, conditions, kind })),
        ),
      ),
    ),
  );

  /** The one URL of a CDN build, with the target and conditions that esbuild's options give. */
  function buildUrl({ cdn, platform, conditions }: TableCase, subpath: string): string {
    if (cdn === "jsdelivr") return `${npm}/pkg@1.0.0${subpath}/+esm`;
    if (cdn === "esm") {
      // esm.sh always gets a target; the conditions follow it.
      const target = platform === "node" ? "node" : "es2022";
      return `${esm}/pkg@1.0.0${subpath}?target=${target}${conditions ? "&conditions=custom" : ""}`;
    }
    // esm.unpkg.com gets a target only for a Node build, and its query is sorted.
    const query = [conditions && "conditions=custom", platform === "node" && "target=node"]
      .filter(Boolean)
      .join("&");
    return `${unpkgEsm}/pkg@1.0.0${subpath}${query ? `?${query}` : ""}`;
  }

  it.each(tableCases)(
    "$cdn, mode $mode, platform $platform, conditions $conditions: $kind",
    async (testCase) => {
      const { cdn, mode, platform, conditions, kind } = testCase;
      const stylesheet = kind === "css-import" || kind === "asset";
      const subpath = stylesheet ? "/style.css" : "";
      const outcome = expectedOutcome(testCase);

      let url: string;
      if (outcome === "build") {
        url = buildUrl(testCase, subpath);
        serve([
          cdnBody(url, stylesheet ? ".fixture { color: red; }" : "export const actual = 42;"),
        ]);
      } else {
        const root = `${publishedBase[cdn]}/pkg@1.0.0`;
        // Only esm.sh needs a mark to serve the published file, and package.json needs none.
        url = `${root}/${stylesheet ? "style.css" : "index.js"}${cdn === "esm" ? "?raw=true" : ""}`;
        serve([
          cdnManifest(`${root}/package.json`, {
            name: "pkg",
            version: "1.0.0",
            main: "./index.js",
          }),
          cdnBody(
            url,
            stylesheet
              ? ".fixture { color: red; }"
              : kind === "require"
                ? "exports.actual = 42;"
                : "export const actual = 42;",
          ),
        ]);
      }

      const source = {
        import: 'export { actual } from "pkg";',
        require: 'export const actual = require("pkg").actual;',
        "css-import": '@import "pkg/style.css";',
        asset:
          'import css from "pkg/style.css"; export const actual = css.includes("fixture") && 42;',
      }[kind];
      const esbuildOptions: BuildOptions = { platform, conditions };
      if (kind === "css-import") {
        esbuildOptions.stdin = { contents: source, loader: "css" };
        esbuildOptions.outdir = "out";
      }
      if (kind === "asset") esbuildOptions.loader = { ".css": "text" };

      const result = await buildCdnCase(
        source,
        { cdn, mode, versions: { pkg: "1.0.0" } },
        esbuildOptions,
      );
      expect(cdnInputs(result)).toEqual([url]);
      // Only a require() of a build goes through a view, and the view is of that build.
      expect(commonJsViewInputs(result)).toEqual(
        kind === "require" && outcome === "build" ? [url] : [],
      );
      if (kind === "css-import") {
        const css = result.outputFiles?.find((file) => file.path.endsWith(".css"))?.text;
        expect(css).toMatch(/\.fixture\s*\{/u);
      } else {
        expect(valueOf(result)).toBe(42);
      }
    },
  );

  it("requests no build setting from esm.sh in auto mode for a Node build", async () => {
    // The derived target `node` is a build setting. Published files get none of it.
    serve([
      cdnManifest(`${esm}/pkg@1.0.0/package.json`, {
        name: "pkg",
        version: "1.0.0",
        exports: { node: "./node.js", default: "./browser.js" },
      }),
      cdnBody(`${esm}/pkg@1.0.0/node.js?raw=true`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "pkg";',
      { cdn: "esm", versions: { pkg: "1.0.0" } },
      { platform: "node" },
    );
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${esm}/pkg@1.0.0/node.js?raw=true`]);
  });

  it("keeps the esm.sh build in auto mode for the neutral platform", async () => {
    serve([cdnBody(`${esm}/pkg@1.0.0?target=es2022`, "export const actual = 42;")]);
    const result = await buildCdnCase(
      'export { actual } from "pkg";',
      { cdn: "esm", versions: { pkg: "1.0.0" } },
      { platform: "neutral" },
    );
    expect(valueOf(result)).toBe(42);
  });

  it("uses jsDelivr published files in auto mode for the neutral platform", async () => {
    serve([
      cdnManifest(`${npm}/pkg@1.0.0/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(`${npm}/pkg@1.0.0/index.js`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "pkg";',
      { cdn: "jsdelivr", versions: { pkg: "1.0.0" } },
      { platform: "neutral" },
    );
    expect(valueOf(result)).toBe(42);
  });

  it("keeps jsDelivr's build in auto mode for an empty esbuild conditions list", async () => {
    serve([cdnBody(`${npm}/pkg@1.0.0/+esm`, "export const actual = 42;")]);
    const result = await buildCdnCase(
      'export { actual } from "pkg";',
      { cdn: "jsdelivr", versions: { pkg: "1.0.0" } },
      { conditions: [] },
    );
    expect(valueOf(result)).toBe(42);
  });
});

describe("build defaults derived from esbuild's options", () => {
  const source = 'export { actual } from "pkg";';
  const answer = "export const actual = 42;";

  const derivedCases: {
    name: string;
    options: Options;
    esbuild: BuildOptions;
    url: string;
  }[] = [
    {
      name: "esm.sh: es2022 for the browser platform",
      options: { cdn: "esm" },
      esbuild: {},
      url: `${esm}/pkg@1.0.0?target=es2022`,
    },
    {
      name: "esm.sh: es2022 for the neutral platform",
      options: { cdn: "esm" },
      esbuild: { platform: "neutral" },
      url: `${esm}/pkg@1.0.0?target=es2022`,
    },
    {
      // Auto mode selects published files for a Node build, so the build is asked for.
      name: "esm.sh: node for the Node platform, in mode cdn-build",
      options: { cdn: "esm", mode: "cdn-build" },
      esbuild: { platform: "node" },
      url: `${esm}/pkg@1.0.0?target=node`,
    },
    {
      name: "esm.sh: build.target wins over the Node platform, in mode cdn-build",
      options: { cdn: "esm", mode: "cdn-build", build: { target: "es2020" } },
      esbuild: { platform: "node" },
      url: `${esm}/pkg@1.0.0?target=es2020`,
    },
    {
      name: "esm.sh: esbuild's conditions",
      options: { cdn: "esm" },
      esbuild: { conditions: ["worker", "custom"] },
      url: `${esm}/pkg@1.0.0?target=es2022&conditions=worker%2Ccustom`,
    },
    {
      name: "esm.sh: build.conditions wins over esbuild's conditions",
      options: { cdn: "esm", build: { conditions: ["react-server"] } },
      esbuild: { conditions: ["worker"] },
      url: `${esm}/pkg@1.0.0?target=es2022&conditions=react-server`,
    },
    {
      name: "esm.sh: an empty build.conditions list sends none of esbuild's conditions",
      options: { cdn: "esm", build: { conditions: [] } },
      esbuild: { conditions: ["worker"] },
      url: `${esm}/pkg@1.0.0?target=es2022`,
    },
    {
      name: "esm.sh: no conditions for an empty esbuild list",
      options: { cdn: "esm" },
      esbuild: { conditions: [] },
      url: `${esm}/pkg@1.0.0?target=es2022`,
    },
    {
      name: "esm.unpkg.com: no target for the browser platform",
      options: { cdn: "unpkg", mode: "cdn-build" },
      esbuild: {},
      url: `${unpkgEsm}/pkg@1.0.0`,
    },
    {
      name: "esm.unpkg.com: node for the Node platform, and esbuild's conditions",
      options: { cdn: "unpkg", mode: "cdn-build" },
      esbuild: { platform: "node", conditions: ["custom"] },
      url: `${unpkgEsm}/pkg@1.0.0?conditions=custom&target=node`,
    },
    {
      name: "esm.unpkg.com: build.target and build.conditions win",
      options: {
        cdn: "unpkg",
        mode: "cdn-build",
        build: { target: "ES2020", conditions: ["worker"] },
      },
      esbuild: { platform: "node", conditions: ["custom"] },
      url: `${unpkgEsm}/pkg@1.0.0?conditions=worker&target=es2020`,
    },
  ];

  it.each(derivedCases)("$name", async ({ options, esbuild, url }) => {
    serve([cdnBody(url, answer)]);
    const result = await buildCdnCase(source, { ...options, versions: { pkg: "1.0.0" } }, esbuild);
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([url]);
  });

  it("sends no build setting with a published file or its package.json", async () => {
    serve([
      cdnManifest(`${esm}/pkg@1.0.0/package.json`, {
        name: "pkg",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody(`${esm}/pkg@1.0.0/index.js?raw=true`, answer),
    ]);
    const result = await buildCdnCase(
      source,
      {
        cdn: "esm",
        mode: "published",
        build: { target: "node", conditions: ["custom"], dev: true, deps: ["dep@1.0.0"] },
        versions: { pkg: "1.0.0" },
      },
      { platform: "node", conditions: ["worker"] },
    );
    expect(valueOf(result)).toBe(42);
  });
});

describe("the packages option", () => {
  /** Two packages of the app: `first` and `second` each export a number, and the sum must be 42. */
  const sum = (first: string, second: string) => `
    import { value as first } from ${JSON.stringify(first)};
    import { value as second } from ${JSON.stringify(second)};
    export const actual = first + second;
  `;
  const value = (number: number) => `export const value = ${number};`;
  const publishedPackage = (base: string, id: string, number: number, raw = "") => [
    cdnManifest(`${base}/${id}/package.json`, {
      name: id.slice(0, id.lastIndexOf("@")),
      version: id.slice(id.lastIndexOf("@") + 1),
      main: "./index.js",
    }),
    cdnBody(`${base}/${id}/index.js${raw}`, value(number)),
  ];

  it("sends one package to another CDN and mode by its exact name", async () => {
    serve([
      cdnBody(`${esm}/app-lib@1.0.0?target=es2022`, value(40)),
      ...publishedPackage(npm, "dep@2.0.0", 2),
    ]);
    const result = await buildCdnCase(sum("app-lib", "dep"), {
      cdn: "esm",
      versions: { "app-lib": "1.0.0", dep: "2.0.0" },
      packages: { dep: { cdn: "jsdelivr", mode: "published" } },
    });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([
      `${npm}/dep@2.0.0/index.js`,
      `${esm}/app-lib@1.0.0?target=es2022`,
    ]);
  });

  it("applies the override to a subpath import and to a scoped name", async () => {
    serve([
      cdnBody(`${npm}/@scope/ui@1.0.0/button/+esm`, value(40)),
      cdnBody(`${esm}/other@1.0.0/button?target=es2022`, value(2)),
    ]);
    const result = await buildCdnCase(sum("@scope/ui/button", "other/button"), {
      versions: { "@scope/ui": "1.0.0", other: "1.0.0" },
      packages: { "@scope/ui": { cdn: "jsdelivr" } },
    });
    expect(valueOf(result)).toBe(42);
  });

  it("matches a pattern against the package name, and leaves other packages alone", async () => {
    serve([
      ...publishedPackage(esm, "@scope/a@1.0.0", 40, "?raw=true"),
      // "@scopes/b" and "scope" do not match "@scope/*".
      cdnBody(`${esm}/@scopes/b@1.0.0?target=es2022`, value(1)),
      cdnBody(`${esm}/scope@1.0.0?target=es2022`, value(1)),
    ]);
    const result = await buildCdnCase(
      `import { value as a } from "@scope/a";
       import { value as b } from "@scopes/b";
       import { value as c } from "scope";
       export const actual = a + b + c;`,
      {
        versions: { "@scope/a": "1.0.0", "@scopes/b": "1.0.0", scope: "1.0.0" },
        packages: { "@scope/*": { mode: "published" } },
      },
    );
    expect(valueOf(result)).toBe(42);
  });

  it.each([
    { pattern: "*", name: "anything" },
    { pattern: "*-plugin", name: "my-plugin" },
    { pattern: "lib-*-core", name: "lib-x-core" },
    { pattern: "@*/core", name: "@scope/core" },
    // A dot in a pattern is a dot, not "any character".
    { pattern: "pkg.js*", name: "pkg.js-extra" },
  ])("matches the pattern $pattern against $name", async ({ pattern, name }) => {
    serve([cdnBody(`${unpkgEsm}/${name}@1.0.0`, value(42))]);
    const result = await buildCdnCase(`export { value as actual } from "${name}";`, {
      versions: { [name]: "1.0.0" },
      packages: { [pattern]: { cdn: "unpkg", mode: "cdn-build" } },
    });
    expect(valueOf(result)).toBe(42);
  });

  it.each([
    { pattern: "*-plugin", name: "my-plugins" },
    { pattern: "pkg.js", name: "pkgxjs" },
    { pattern: "pkg.j*", name: "pkgxjs" },
    { pattern: "react", name: "react-dom" },
  ])("does not match the key $pattern against $name", async ({ pattern, name }) => {
    serve([cdnBody(`${esm}/${name}@1.0.0?target=es2022`, value(42))]);
    const result = await buildCdnCase(`export { value as actual } from "${name}";`, {
      versions: { [name]: "1.0.0" },
      packages: { [pattern]: { cdn: "unpkg", mode: "cdn-build" } },
    });
    expect(valueOf(result)).toBe(42);
  });

  describe("precedence", () => {
    const versions = { "@scope/ui-button": "1.0.0" };
    const source = 'export { value as actual } from "@scope/ui-button";';

    it("lets an exact name win over every pattern, whatever the order of the keys", async () => {
      serve([cdnBody(`${npm}/@scope/ui-button@1.0.0/+esm`, value(42))]);
      const result = await buildCdnCase(source, {
        versions,
        packages: {
          "@scope/ui-button-*": { cdn: "unpkg" },
          "@scope/ui-button": { cdn: "jsdelivr" },
          "@scope/ui-butto*": { cdn: "unpkg" },
          "*": { cdn: "unpkg" },
        },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("lets the longest matching pattern win, whatever the order of the keys", async () => {
      serve([cdnBody(`${npm}/@scope/ui-button@1.0.0/+esm`, value(42))]);
      const result = await buildCdnCase(source, {
        versions,
        packages: {
          "*": { cdn: "unpkg" },
          "@scope/ui-*": { cdn: "jsdelivr" },
          "@scope/*": { cdn: "unpkg" },
          // Longer, but it does not match.
          "@scope/ui-buttons-*": { cdn: "unpkg" },
        },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("lets the first of two matching patterns of equal length win", async () => {
      serve([cdnBody(`${npm}/@scope/ui-button@1.0.0/+esm`, value(42))]);
      const result = await buildCdnCase(source, {
        versions,
        packages: { "@scope/*": { cdn: "jsdelivr" }, "*-button": { cdn: "unpkg" } },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("applies one entry only: a pattern that loses adds nothing to the winner", async () => {
      // The pattern asks for a development build on UNPKG. The exact entry only sets the mode,
      // so the package stays on the global CDN and gets no `dev`.
      serve([cdnBody(`${esm}/@scope/ui-button@1.0.0?target=es2022`, value(42))]);
      const result = await buildCdnCase(source, {
        versions,
        packages: {
          "@scope/*": { cdn: "unpkg", mode: "cdn-build", build: { dev: true } },
          "@scope/ui-button": { mode: "cdn-build" },
        },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("keeps each global setting that the entry does not name", async () => {
      // The entry only names the CDN, so the global mode "published" still applies.
      serve(publishedPackage(unpkg, "@scope/ui-button@1.0.0", 42));
      const result = await buildCdnCase(source, {
        cdn: "jsdelivr",
        mode: "published",
        versions,
        packages: { "@scope/ui-button": { cdn: "unpkg" } },
      });
      expect(valueOf(result)).toBe(42);
    });
  });

  describe("build merging", () => {
    it("merges a package's build over the global build key by key", async () => {
      serve([
        // Global settings only.
        cdnBody(
          `${esm}/app-lib@1.0.0?deps=react%4019.1.0&dev=true&target=es2020&external=react`,
          value(40),
        ),
        // `target` and `external` replaced, `conditions` added, `deps` and `dev` inherited.
        cdnBody(
          `${esm}/dep@2.0.0?deps=react%4019.1.0&dev=true&target=esnext&conditions=worker&external=scheduler`,
          value(2),
        ),
      ]);
      const result = await buildCdnCase(sum("app-lib", "dep"), {
        versions: { "app-lib": "1.0.0", dep: "2.0.0" },
        build: { deps: ["react@19.1.0"], dev: true, target: "es2020", external: ["react"] },
        packages: {
          dep: { build: { target: "esnext", conditions: ["worker"], external: ["scheduler"] } },
        },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("keeps the global value for a key that the package sets to undefined", async () => {
      serve([cdnBody(`${esm}/dep@2.0.0?dev=true&target=es2020`, value(42))]);
      const result = await buildCdnCase('export { value as actual } from "dep";', {
        versions: { dep: "2.0.0" },
        build: { dev: true, target: "es2020" },
        packages: { dep: { build: { target: undefined, dev: undefined } } },
      });
      expect(valueOf(result)).toBe(42);
    });

    it("merges the build of a package on another CDN, and derives its target there", async () => {
      serve([
        cdnBody(`${esm}/app-lib@1.0.0?dev=true&target=node`, value(40)),
        cdnBody(`${unpkgEsm}/dep@2.0.0?deps=react%4019.1.0&dev=&target=node`, value(2)),
      ]);
      const result = await buildCdnCase(
        sum("app-lib", "dep"),
        {
          // Auto mode selects published files for a Node build, so the build is asked for.
          mode: "cdn-build",
          versions: { "app-lib": "1.0.0", dep: "2.0.0" },
          build: { dev: true },
          packages: {
            dep: { cdn: "unpkg", build: { deps: ["react@19.1.0"] } },
          },
        },
        { platform: "node" },
      );
      expect(valueOf(result)).toBe(42);
    });

    it("ignores the global build for a package that an entry sends to jsDelivr", async () => {
      serve([
        cdnBody(`${esm}/app-lib@1.0.0?dev=true&target=es2020`, value(40)),
        cdnBody(`${npm}/dep@2.0.0/+esm`, value(2)),
      ]);
      const result = await buildCdnCase(sum("app-lib", "dep"), {
        versions: { "app-lib": "1.0.0", dep: "2.0.0" },
        build: { dev: true, target: "es2020" },
        packages: { dep: { cdn: "jsdelivr" } },
      });
      expect(valueOf(result)).toBe(42);
    });
  });
});

describe("one module ID for a package that a CDN build of another package imports by URL", () => {
  // The app and the library must read one mutable object, as React's hook dispatcher is.
  const core = "export const state = { value: 0 };";
  const coreCommonJs = "exports.state = { value: 0 };";
  const lib = (reactUrl: string) =>
    `import { state } from "${reactUrl}"; export const bump = () => { state.value = 42; };`;
  const appSource = `
    import { state } from "react";
    import { bump } from "lib";
    bump();
    export const actual = state.value;
  `;
  const versions = { lib: "1.0.0", react: "19.1.0" };
  const reactManifest = (base: string) =>
    cdnManifest(`${base}/react@19.1.0/package.json`, {
      name: "react",
      version: "19.1.0",
      main: "./index.js",
    });

  it("requests published files for a package in mode published that a jsDelivr build names", async () => {
    serve([
      cdnBody(`${npm}/lib@1.0.0/+esm`, lib("/npm/react@19.1.0/+esm")),
      reactManifest(npm),
      cdnBody(`${npm}/react@19.1.0/index.js`, coreCommonJs),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "jsdelivr",
      versions,
      packages: { react: { mode: "published" } },
    });
    expect(valueOf(result)).toBe(42);
    // No /npm/react@19.1.0/+esm: the URL in the build resolved to the app's own module.
    expect(cdnInputs(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.0/index.js`]);
  });

  it("applies a compatible pin first, then the plan, to the version that a jsDelivr build names", async () => {
    serve([
      cdnBody(`${npm}/lib@1.0.0/+esm`, lib("/npm/react@19.0.0/+esm")),
      reactManifest(npm),
      cdnBody(`${npm}/react@19.1.0/index.js`, coreCommonJs),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "jsdelivr",
      versions,
      packages: { react: { mode: "published" } },
    });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.1.0/index.js`]);
  });

  it("requests another CDN for a package that an esm.sh build names by a peer range", async () => {
    serve([
      cdnBody(`${esm}/lib@1.0.0?target=es2022`, lib("/react@>=18.0.0?target=es2022")),
      cdnBody(`${npm}/react@19.1.0/+esm`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "esm",
      versions,
      packages: { react: { cdn: "jsdelivr" } },
    });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([
      `${npm}/react@19.1.0/+esm`,
      `${esm}/lib@1.0.0?target=es2022`,
    ]);
  });

  it("requests esm.sh for a package that an esm.unpkg.com build names by absolute URL", async () => {
    serve([
      cdnBody(`${unpkgEsm}/lib@1.0.0`, lib(`${unpkgEsm}/react@19.3.1`)),
      cdnBody(`${esm}/react@19.1.0?target=es2022`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "unpkg",
      mode: "cdn-build",
      versions,
      packages: { react: { cdn: "esm" } },
    });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([
      `${esm}/react@19.1.0?target=es2022`,
      `${unpkgEsm}/lib@1.0.0`,
    ]);
  });

  it("requests published esm.sh files for a subpath that a jsDelivr build names", async () => {
    serve([
      cdnBody(
        `${npm}/lib@1.0.0/+esm`,
        'export { actual } from "/npm/react@19.1.0/jsx-runtime/+esm";',
      ),
      reactManifest(esm),
      cdnBody(`${esm}/react@19.1.0/jsx-runtime.js?raw=true`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', {
      cdn: "jsdelivr",
      versions,
      packages: { react: { cdn: "esm", mode: "published" } },
    });
    expect(valueOf(result)).toBe(42);
  });

  it("requests the CDN build of a package in mode cdn-build that a published file imports", async () => {
    serve([
      cdnManifest(`${unpkg}/lib@1.0.0/package.json`, {
        name: "lib",
        version: "1.0.0",
        main: "./index.js",
        peerDependencies: { react: ">=18.0.0" },
      }),
      cdnBody(`${unpkg}/lib@1.0.0/index.js`, lib("react")),
      cdnBody(`${unpkgEsm}/react@19.1.0`, core),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "unpkg",
      versions,
      packages: { react: { mode: "cdn-build" } },
    });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${unpkgEsm}/react@19.1.0`, `${unpkg}/lib@1.0.0/index.js`]);
  });

  it("keeps the app's import and a build's URL apart only where the versions cannot be shared", async () => {
    // Without a pin the app asks for react@latest and the build names 19.0.0. jsDelivr pins
    // the tag to the manifest's version, which here is the one that the build names.
    serve([
      cdnManifest(`${npm}/react@latest/package.json`, { name: "react", version: "19.0.0" }),
      cdnBody(`${npm}/lib@1.0.0/+esm`, lib("/npm/react@19.0.0/+esm")),
      cdnBody(`${npm}/react@19.0.0/+esm`, core),
    ]);
    const result = await buildCdnCase(appSource, { cdn: "jsdelivr", versions: { lib: "1.0.0" } });
    expect(valueOf(result)).toBe(42);
    expect(cdnInputs(result)).toEqual([`${npm}/lib@1.0.0/+esm`, `${npm}/react@19.0.0/+esm`]);
  });

  it("uses the version that build.deps names for a package without a pin", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?deps=react%4019.1.0&target=es2022`,
        'export { actual } from "/react@>=18.0.0?target=es2022";',
      ),
      cdnBody(`${esm}/react@19.1.0?deps=react%4019.1.0&target=es2022`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', {
      versions: { lib: "1.0.0" },
      build: { deps: ["react@19.1.0"] },
    });
    expect(valueOf(result)).toBe(42);
  });

  it("leaves a package external that build.external and esbuild's external both list", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?target=es2022&external=react`,
        'export { actual } from "/react@>=18.0.0/jsx-runtime?target=es2022";',
      ),
    ]);
    const result = await buildCdnCase(
      'export { actual } from "lib";',
      { versions: { lib: "1.0.0" }, build: { external: ["react"] } },
      { format: "esm", external: ["react"] },
    );
    const imports = Object.values(result.metafile?.outputs ?? {}).flatMap(
      (output) => output.imports,
    );
    expect(imports).toEqual([
      { path: "react/jsx-runtime", kind: "import-statement", external: true },
    ]);
  });

  it("uses a relative path, a build output path, and a published file in a build as written", async () => {
    serve([
      cdnBody(
        `${esm}/lib@1.0.0?target=es2022`,
        `import a from "./chunk.mjs?v=1";
         import b from "/react@19.0.0/es2022/react.mjs";
         import c from "/react@19.0.0/index.js?raw";
         export const actual = a + b + c;`,
      ),
      cdnBody(`${esm}/chunk.mjs?v=1`, "export default 30;"),
      cdnBody(`${esm}/react@19.0.0/es2022/react.mjs`, "export default 10;"),
      cdnBody(`${esm}/react@19.0.0/index.js?raw`, "export default 2;"),
    ]);
    const result = await buildCdnCase('export { actual } from "lib";', { versions });
    expect(valueOf(result)).toBe(42);
  });
});
