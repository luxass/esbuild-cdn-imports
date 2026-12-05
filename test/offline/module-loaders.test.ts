import { basename } from "node:path";
import { types } from "node:util";

import type { BuildOptions, Loader } from "esbuild";
import { context } from "esbuild";
import { HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { selectModuleLoader } from "../../src/core/load/module-loader-selection";
import type { Options } from "../../src/index";
import { CDNImports } from "../../src/index";
import { buildCdnCase, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";
import { importDefault } from "./synthetic-cdn-packages";

const serve = useCdnHttp();

type Route = Parameters<typeof serve>[0][number];

// Every import is an explicit URL, so no test in the first group requests a package.json.
const base = "https://unpkg.com/fixture@1.0.0";

const unpkg: Options = { cdn: "unpkg" };

const json = '{"value":42}';

const stylesheet = ".fixture { color: red; }";

const moduleSource = "export const actual = 42;";

const wasmHeader = "0061736d01000000";

const wasmBytes = Uint8Array.from(Buffer.from(wasmHeader, "hex"));

/** Serves a body with exactly this content type, or with no content-type header at all. */
function cdnTyped(url: string, body: string, contentType?: string): Route {
  // A string body would make the Response add text/plain; a byte body adds nothing.
  const bytes = new TextEncoder().encode(body);
  const headers = contentType === undefined ? undefined : { "content-type": contentType };
  return { url, response: () => new HttpResponse(bytes, { headers }) };
}

const reexportActual = (url: string) => `export { actual } from ${JSON.stringify(url)};`;

/** Bundles the source and returns the `actual` export of the JavaScript output. */
async function buildValue(source: string, plugin: Options = unpkg, options?: BuildOptions) {
  const result = await buildCdnCase(source, plugin, options);
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

describe("loader for a fetched module", () => {
  it.each<[string, Route]>([
    // cdnBody answers with text/plain, so only the extension can select the CSS loader.
    ["a .css URL", cdnBody(`${base}/style.css`, stylesheet)],
    ["an extensionless URL served as text/css", cdnTyped(`${base}/style`, stylesheet, "text/css")],
  ])("emits a CSS output file for %s", async (_name, route) => {
    serve([route]);
    const result = await buildCdnCase(`import ${JSON.stringify(route.url)};`, unpkg, {
      format: "esm",
      outdir: "out",
    });
    const css = result.outputFiles?.find((file) => file.path.endsWith(".css"));
    expect(css?.text).toMatch(/\.fixture\s*\{\s*color:\s*red;?\s*\}/u);
  });

  it.each([
    ["text", ".css", stylesheet],
    ["base64", ".data", Buffer.from(stylesheet).toString("base64")],
  ] as const)("applies the user's %s loader to a %s URL", async (loader, extension, expected) => {
    const url = `${base}/asset${extension}`;
    serve([cdnBody(url, stylesheet)]);
    const actual = await buildValue(importDefault(url), unpkg, {
      loader: { [extension]: loader },
    });
    expect(actual).toBe(expected);
  });

  it("emits a .wasm asset and references it from JavaScript when the user selects the file loader", async () => {
    const url = `${base}/module.wasm`;
    serve([{ url, response: () => new HttpResponse(wasmBytes) }]);
    const result = await buildCdnCase(importDefault(url), unpkg, {
      loader: { ".wasm": "file" },
      outdir: "out",
    });
    const asset = result.outputFiles?.find((file) => file.path.endsWith(".wasm"));
    const script = result.outputFiles?.find((file) => file.path.endsWith(".js"));
    expect(Buffer.from(asset?.contents ?? []).toString("hex")).toMatch(
      new RegExp(`^${wasmHeader}`, "u"),
    );
    expect(readCdnCaseValue(script?.text ?? "")).toBe(`./${basename(asset?.path ?? "")}`);
  });

  it("exposes .wasm bytes as a Uint8Array when the user selects the binary loader", async () => {
    const url = `${base}/module.wasm`;
    serve([{ url, response: () => new HttpResponse(wasmBytes) }]);
    // The bundle runs in this Node. For a newer target esbuild decodes the bytes with
    // Uint8Array.fromBase64, which Node 24 does not have.
    const actual = await buildValue(importDefault(url), unpkg, {
      loader: { ".wasm": "binary" },
      target: "node22",
    });
    // The bundle runs in another realm, where `instanceof Uint8Array` would be false.
    expect(types.isUint8Array(actual)).toBe(true);
    expect(Buffer.from(actual as Uint8Array).toString("hex")).toBe(wasmHeader);
  });

  it("loads a .txt URL as text by default", async () => {
    const url = `${base}/notes.txt`;
    serve([cdnBody(url, "plain text, not JavaScript")]);
    expect(await buildValue(importDefault(url))).toBe("plain text, not JavaScript");
  });

  it.each([".mts", ".cts"])("compiles a %s URL as TypeScript", async (extension) => {
    const url = `${base}/typed${extension}`;
    serve([cdnBody(url, "export const actual: number = 42;")]);
    expect(await buildValue(reexportActual(url))).toBe(42);
  });

  const extensionless = `${base}/data`;
  it.each<[string, { entry: string; routes: Route[]; plugin?: Options }]>([
    [
      // An extension inside the query must not replace the one in the pathname.
      "a .json URL with a query string",
      {
        entry: `${base}/data.json?download=notes.txt`,
        routes: [cdnBody(`${base}/data.json?download=notes.txt`, json)],
      },
    ],
    [
      "an extensionless URL that redirects to a .json URL",
      {
        entry: extensionless,
        routes: [
          {
            url: extensionless,
            response: () => HttpResponse.redirect(`${extensionless}.json`, 302),
          },
          cdnBody(`${extensionless}.json`, json),
        ],
      },
    ],
    ...["application/json", "application/json; charset=utf-8", "application/ld+json"].map(
      (contentType): [string, { entry: string; routes: Route[] }] => [
        `an extensionless URL served as ${contentType}`,
        { entry: extensionless, routes: [cdnTyped(extensionless, json, contentType)] },
      ],
    ),
    [
      "a .json URL despite defaultLoader text",
      {
        entry: `${base}/data.json`,
        routes: [cdnBody(`${base}/data.json`, json)],
        plugin: { cdn: "unpkg", defaultLoader: "text" },
      },
    ],
  ])("loads %s as JSON", async (_name, { entry, routes, plugin }) => {
    serve(routes);
    const source = `import data from ${JSON.stringify(entry)}; export const actual = data.value;`;
    expect(await buildValue(source, plugin)).toBe(42);
  });

  it.each<[string, Route, Options?]>([
    [
      "an extensionless URL served as application/javascript",
      cdnTyped(`${base}/entry`, moduleSource, "application/javascript"),
    ],
    ["an extensionless URL served without a content type", cdnTyped(`${base}/entry`, moduleSource)],
    [
      // `+esm` is a jsDelivr path segment, and `.json` is not in the last segment.
      "a jsDelivr /+esm URL of a .json file",
      cdnTyped(
        "https://cdn.jsdelivr.net/npm/fixture@1.0.0/data.json/+esm",
        moduleSource,
        "application/javascript; charset=utf-8",
      ),
      { cdn: "jsdelivr" },
    ],
  ])("loads %s as JavaScript", async (_name, route, plugin) => {
    serve([route]);
    expect(await buildValue(reexportActual(route.url), plugin)).toBe(42);
  });

  it("prefers an explicit defaultLoader to the content type of an extensionless URL", async () => {
    serve([cdnTyped(extensionless, json, "application/json")]);
    const actual = await buildValue(importDefault(extensionless), {
      cdn: "unpkg",
      defaultLoader: "text",
    });
    expect(actual).toBe(json);
  });

  it("prefers the user's loader map to the default loader of a .js URL", async () => {
    const url = `${base}/view.js`;
    serve([
      cdnBody(
        url,
        "const h = (tag, props, child) => `${tag}:${child}`; export const actual = <b>ok</b>;",
      ),
    ]);
    const actual = await buildValue(reexportActual(url), unpkg, {
      loader: { ".js": "jsx" },
      jsx: "transform",
      jsxFactory: "h",
    });
    expect(actual).toBe("b:ok");
  });
});

describe("package metadata in one esbuild context", () => {
  const unpkgRoot = "https://unpkg.com/watch-fixture";
  const jsdelivrRoot = "https://cdn.jsdelivr.net/npm/watch-fixture";

  it.each<[string, Options, (version: string, value: number) => Route[]]>([
    [
      "UNPKG raw",
      { cdn: "unpkg" },
      (version, value) => [
        cdnManifest(`${unpkgRoot}@latest/package.json`, {
          name: "watch-fixture",
          version,
          main: "./index.js",
        }),
        cdnBody(`${unpkgRoot}@${version}/index.js`, `export const actual = ${value};`),
      ],
    ],
    [
      "jsDelivr transformed",
      { cdn: "jsdelivr" },
      (version, value) => [
        cdnManifest(`${jsdelivrRoot}@latest/package.json`, {
          name: "watch-fixture",
          version,
          main: "./index.js",
          module: "./index.js",
        }),
        // jsDelivr names the source file in a banner; the plugin may check it for a root URL.
        cdnBody(
          `${jsdelivrRoot}@${version}/+esm`,
          `/**
 * Bundled by jsDelivr using Rollup v4.34.8 and esbuild v0.25.0
 * Original file: /npm/watch-fixture@${version}/index.js
 */
export const actual = ${value};`,
        ),
      ],
    ],
  ])("requests the %s manifest again for each rebuild", async (_mode, plugin, routes) => {
    const watch = await context({
      stdin: { contents: 'export { actual } from "watch-fixture";' },
      bundle: true,
      format: "iife",
      globalName: "result",
      logLevel: "silent",
      write: false,
      plugins: [CDNImports(plugin)],
    });
    const rebuildValue = async () => {
      const result = await watch.rebuild();
      expect(result.warnings).toEqual([]);
      return readCdnCaseValue(result.outputFiles[0]?.text ?? "");
    };
    try {
      serve(routes("1.0.0", 1));
      expect(await rebuildValue()).toBe(1);
      serve.verify();

      // The strict ledger fails here unless the second build requests the manifest again.
      serve(routes("2.0.0", 2));
      expect(await rebuildValue()).toBe(2);
    } finally {
      await watch.dispose();
    }
  });
});

// The rule that selects the esbuild loader of a downloaded file, without a build. The README
// section "Loaders" gives the order: an import attribute, esbuild's `loader` option and
// esbuild's defaults by extension, the plugin's `defaultLoader`, and the content type.
const select = (
  url: string,
  contentType: string | null = null,
  settings: Parameters<typeof selectModuleLoader>[2] = {},
) => selectModuleLoader(new URL(url), contentType, settings);

describe("an extension with more than one part", () => {
  it.each<[string, Loader]>([
    ["https://unpkg.com/pkg@1.0.0/button.module.css", "local-css"],
    ["https://esm.sh/pkg@1.0.0/button.module.css?raw=true", "local-css"],
    ["https://unpkg.com/pkg@1.0.0/style.css", "css"],
    ["https://unpkg.com/pkg@1.0.0/jquery.min.js", "js"],
    ["https://unpkg.com/pkg@1.0.0/types.d.ts", "ts"],
    ["https://unpkg.com/pkg@1.0.0/data.schema.json", "json"],
  ])("selects esbuild's default for %s: %s", (url, loader) => {
    expect(select(url)).toBe(loader);
  });

  it("prefers the longest extension that esbuild's loader option has", () => {
    const configuredLoaders: Record<string, Loader> = {
      ".css": "text",
      ".module.css": "css",
      ".worker.js": "text",
    };
    expect(select("https://unpkg.com/p@1.0.0/a.module.css", null, { configuredLoaders })).toBe(
      "css",
    );
    expect(select("https://unpkg.com/p@1.0.0/a.css", null, { configuredLoaders })).toBe("text");
    expect(select("https://unpkg.com/p@1.0.0/a.worker.js", null, { configuredLoaders })).toBe(
      "text",
    );
    expect(select("https://unpkg.com/p@1.0.0/a.js", null, { configuredLoaders })).toBe("js");
  });

  it("lets a short entry of the loader option apply to a longer name that has no entry", () => {
    expect(
      select("https://unpkg.com/p@1.0.0/a.min.js", null, { configuredLoaders: { ".js": "jsx" } }),
    ).toBe("jsx");
  });

  it("reads no extension from the version of a package URL", () => {
    // "@1.2.3" ends with ".3", and "lodash.debounce@4.0.8" has more dots.
    const configuredLoaders: Record<string, Loader> = { ".3": "text", ".8": "text" };
    expect(select("https://esm.sh/pkg@1.2.3?target=es2022", "text/plain")).toBe("js");
    expect(select("https://unpkg.com/lodash.debounce@4.0.8", "text/plain")).toBe("js");
    // An entry of the loader option still applies as written.
    expect(select("https://esm.sh/pkg@1.2.3", null, { configuredLoaders })).toBe("text");
  });
});

describe("a file that esbuild has no loader for", () => {
  it.each([
    ["https://unpkg.com/pkg@1.0.0/font.woff2", "font/woff2"],
    ["https://unpkg.com/pkg@1.0.0/font.woff2", "text/plain"],
    ["https://unpkg.com/pkg@1.0.0/font.woff2", null],
    ["https://esm.sh/pkg@1.0.0/logo.png?raw=true", "image/png"],
    ["https://unpkg.com/pkg@1.0.0/module.wasm", "application/wasm"],
    ["https://unpkg.com/pkg@1.0.0/addon.node", "application/octet-stream"],
    ["https://example.test/photo.heic", "image/heic"],
    ["https://example.test/clip.mp4", "video/mp4"],
  ])("has no loader for %s served as %s", (url, contentType) => {
    expect(select(url, contentType)).toBeUndefined();
  });

  it.each<[string, string | null, Loader]>([
    // A URL with no extension keeps the content-type rule.
    ["https://example.test/download", "image/png", "js"],
    ["https://example.test/download", "application/octet-stream", "js"],
    ["https://example.test/data", "application/json", "json"],
    ["https://example.test/style", "text/css; charset=utf-8", "css"],
    // An extension that names no known file type is a part of a module name.
    ["https://unpkg.com/pkg@1.0.0/util.inspect", "text/plain", "js"],
    ["https://unpkg.com/core-js@3.0.0/modules/es.array.map", "text/plain", "js"],
    // A JavaScript content type wins over an extension without a loader.
    ["https://cdn.jsdelivr.net/npm/lodash.debounce", "application/javascript; charset=utf-8", "js"],
    ["https://example.test/widget.svg", "text/javascript", "js"],
    // JSON and CSS content types win too.
    ["https://example.test/world.geojson", "application/geo+json", "json"],
  ])("selects a loader for %s served as %s: %s", (url, contentType, loader) => {
    expect(select(url, contentType)).toBe(loader);
  });

  it("gives the file the plugin's defaultLoader when it is set", () => {
    expect(
      select("https://unpkg.com/p@1.0.0/font.woff2", "font/woff2", { defaultLoader: "file" }),
    ).toBe("file");
  });
});

describe("the type attribute of an import", () => {
  it('selects the JSON loader for with { type: "json" }, whatever the URL and content type are', () => {
    expect(select("https://example.test/settings", "text/plain", { importType: "json" })).toBe(
      "json",
    );
    expect(
      select("https://example.test/settings.js", "text/javascript", { importType: "json" }),
    ).toBe("json");
    expect(select("https://example.test/logo.png", "image/png", { importType: "json" })).toBe(
      "json",
    );
  });

  it("ignores a type that it does not know", () => {
    expect(select("https://example.test/settings.js", null, { importType: "css" })).toBe("js");
  });
});
