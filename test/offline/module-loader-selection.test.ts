import type { Loader } from "esbuild";
import { describe, expect, it } from "vitest";

import { selectModuleLoader } from "../../src/module-loader-selection";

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
