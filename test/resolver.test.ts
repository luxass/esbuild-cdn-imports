import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { build, context } from "esbuild";
import type { BuildOptions } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { CDNImports } from "../src/index";
import type { Options } from "../src/index";

function fixtureFetch(routes: Record<string, string | Response>, missing = 404) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const route = routes[url];
    if (typeof route === "string") return new Response(route);
    return route ?? new Response(null, { status: missing });
  });
}

async function bundle(contents: string, plugin: Options = {}, options: BuildOptions = {}) {
  const result = await build({
    stdin: { contents },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "result",
    logLevel: "silent",
    plugins: [CDNImports(plugin)],
    ...options,
  });
  return result.outputFiles?.[0]?.text ?? "";
}

function readBrowserExports(source: string): Record<string, unknown> {
  const globals: { result?: Record<string, unknown> } = {};
  runInNewContext(source, globals);
  return { ...globals.result };
}

const CDN_CASES = [
  {
    cdn: "esm",
    platform: "browser",
    url: "https://esm.sh/@example/math@1.2.3/add?target=es2022&conditions=module",
  },
  {
    cdn: "esm",
    platform: "node",
    url: "https://esm.sh/@example/math@1.2.3/add?target=node&conditions=module",
  },
  {
    cdn: "jsdelivr",
    platform: "browser",
    url: "https://cdn.jsdelivr.net/npm/@example/math@1.2.3/add/+esm",
  },
  {
    cdn: "unpkg",
    platform: "browser",
    useUnpkgEsm: true,
    url: "https://esm.unpkg.com/@example/math@1.2.3/add?conditions=module&target=es2022",
  },
  {
    cdn: "unpkg",
    platform: "node",
    useUnpkgEsm: true,
    url: "https://esm.unpkg.com/@example/math@1.2.3/add?conditions=module&target=node",
  },
] as const;

describe("transformed npm imports", () => {
  it.each(CDN_CASES)("uses $cdn on $platform for a pinned scoped subpath", async (testCase) => {
    const fetch = fixtureFetch({ [testCase.url]: "export const value = 42;" });
    const output = await bundle(
      'export { value } from "@example/math/add";',
      {
        cdn: testCase.cdn,
        useUnpkgEsm: "useUnpkgEsm" in testCase,
        versions: { "@example/math": "1.2.3" },
        fetch,
      },
      { platform: testCase.platform },
    );
    expect(readBrowserExports(output)).toMatchObject({ value: 42 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retains an explicitly requested version over a versions override", async () => {
    const fetch = fixtureFetch({
      "https://cdn.jsdelivr.net/npm/pkg@2.0.0/+esm": "export default 7;",
    });
    const result = await bundle('export { default } from "pkg@2.0.0";', {
      cdn: "jsdelivr",
      versions: { pkg: "1.0.0" },
      fetch,
    });
    expect(readBrowserExports(result)).toMatchObject({ default: 7 });
  });

  it("follows root-relative esm.sh imports and uses the redirect URL for relative imports", async () => {
    const entry = new Response(
      'export { value } from "./value.js"; export { extra } from "/dep@2/extra.mjs";',
    );
    Object.defineProperty(entry, "url", { value: "https://esm.sh/pkg@1/es2022/index.mjs" });
    const fetch = fixtureFetch({
      "https://esm.sh/pkg@1?target=es2022&conditions=module": entry,
      "https://esm.sh/pkg@1/es2022/value.js": "export const value = 42;",
      "https://esm.sh/dep@2/extra.mjs": "export const extra = 1;",
    });
    const result = await bundle('export * from "pkg@1";', { fetch });
    expect(readBrowserExports(result)).toMatchObject({ value: 42, extra: 1 });
  });

  it("does not add /+esm to URLs already produced by jsDelivr", async () => {
    const fetch = fixtureFetch({
      "https://cdn.jsdelivr.net/npm/pkg@1/+esm": 'export { value } from "/npm/dep@2/+esm";',
      "https://cdn.jsdelivr.net/npm/dep@2/+esm": "export const value = 42;",
    });
    expect(
      readBrowserExports(await bundle('export * from "pkg@1";', { cdn: "jsdelivr", fetch })),
    ).toMatchObject({ value: 42 });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://cdn.jsdelivr.net/npm/pkg@1/+esm",
      "https://cdn.jsdelivr.net/npm/dep@2/+esm",
    ]);
  });
});

describe("raw npm files", () => {
  const exportsManifest = JSON.stringify({
    name: "pkg",
    exports: { ".": { browser: "./web.mjs", require: "./server.cjs", import: "./server.mjs" } },
  });
  it.each([
    ["browser", 'export { value } from "pkg@1";', "web.mjs", "export const value = 'web';", "web"],
    [
      "node",
      'export { value } from "pkg@1";',
      "server.mjs",
      "export const value = 'node-esm';",
      "node-esm",
    ],
    [
      "node",
      'export const value = require("pkg@1").value;',
      "server.cjs",
      "module.exports = { value: 'node-cjs' };",
      "node-cjs",
    ],
  ] as const)("honors %s package exports: %s", async (platform, entry, path, source, value) => {
    const fetch = fixtureFetch({
      "https://unpkg.com/pkg@1/package.json": exportsManifest,
      [`https://unpkg.com/pkg@1/${path}`]: source,
    });
    const result = await bundle(entry, { cdn: "unpkg", fetch }, { platform });
    expect(readBrowserExports(result)).toMatchObject({ value });
  });

  it("uses raw files from jsDelivr for Node and follows npm dependency ranges", async () => {
    const fetch = fixtureFetch({
      "https://cdn.jsdelivr.net/npm/pkg@1/package.json": JSON.stringify({
        name: "pkg",
        main: "index.cjs",
        dependencies: { dep: "^2" },
      }),
      "https://cdn.jsdelivr.net/npm/pkg@1/index.cjs":
        'module.exports = { value: require("dep").value };',
      "https://cdn.jsdelivr.net/npm/dep@%5E2/package.json": JSON.stringify({
        name: "dep",
        main: "index.js",
      }),
      "https://cdn.jsdelivr.net/npm/dep@%5E2/index.js": "module.exports = { value: 42 };",
    });
    const result = await bundle(
      'export const value = require("pkg@1").value;',
      { cdn: "jsdelivr", fetch },
      { platform: "node" },
    );
    expect(readBrowserExports(result)).toMatchObject({ value: 42 });
  });

  it("does not bypass an exports map to access a private subpath", async () => {
    const fetch = fixtureFetch({ "https://unpkg.com/pkg@1/package.json": exportsManifest });
    await expect(bundle('import "pkg@1/private";', { cdn: "unpkg", fetch })).rejects.toThrow(
      /exports|exported entry/u,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("probes extensionless files and folders by GET without relying on HEAD", async () => {
    const fetch = fixtureFetch({
      "https://unpkg.com/pkg@1/package.json": JSON.stringify({ name: "pkg", main: "./folder" }),
      "https://unpkg.com/pkg@1/folder/index.js": 'export { default as data } from "../data.json";',
      "https://unpkg.com/pkg@1/data.json": '{"answer":42}',
    });
    const result = await bundle(
      'export * from "pkg@1";',
      { cdn: "unpkg", fetch },
      { resolveExtensions: [".js"] },
    );
    expect(readBrowserExports(result)).toMatchObject({ data: { answer: 42 } });
    expect(fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it("fetches shared package metadata once per build", async () => {
    const fetch = fixtureFetch({
      "https://unpkg.com/pkg@1/package.json": JSON.stringify({ name: "pkg" }),
      "https://unpkg.com/pkg@1/one.js": "export const one = 1;",
      "https://unpkg.com/pkg@1/two.js": "export const two = 2;",
    });
    await bundle('export * from "pkg@1/one.js"; export * from "pkg@1/two.js";', {
      cdn: "unpkg",
      fetch,
    });
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/package.json"))).toHaveLength(
      1,
    );
  });
});

describe("esbuild interoperability", () => {
  it("keeps Node built-ins external in Node bundles", async () => {
    const fetch = fixtureFetch({
      "https://example.test/entry.js": 'export { extname } from "node:path";',
    });
    const result = await bundle(
      'export * from "https://example.test/entry.js";',
      { fetch },
      { platform: "node", format: "esm" },
    );
    expect(result).toContain('from "node:path"');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports an actionable error for a Node built-in in a browser bundle", async () => {
    const fetch = fixtureFetch({
      "https://example.test/entry.js": 'export { readFile } from "node:fs";',
    });
    await expect(
      bundle('export * from "https://example.test/entry.js";', { fetch }),
    ).rejects.toThrow(/Node built-in node:fs/u);
  });

  it("does not fetch excluded packages, esbuild wildcard externals, or local relatives", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cdn-imports-"));
    try {
      await writeFile(join(directory, "local.js"), "export const local = 6;");
      const fetch = fixtureFetch({
        "https://example.test/entry.js":
          'export { value } from "excluded"; export { ext } from "external-lib/subpath";',
      });
      const relativeImportsHandler = vi.fn(() => undefined);
      const result = await bundle(
        'export * from "./local.js"; export * from "https://example.test/entry.js";',
        {
          fetch,
          exclude: ["excluded"],
          relativeImportsHandler,
        },
        {
          stdin: {
            resolveDir: directory,
            contents: 'export * from "./local.js"; export * from "https://example.test/entry.js";',
          },
          external: ["external-*"],
          format: "esm",
        },
      );
      expect(result).toContain('from "excluded"');
      expect(result).toContain('from "external-lib/subpath"');
      expect(result).toContain("local = 6");
      expect(relativeImportsHandler).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports the URL and HTTP status for a failed fetch", async () => {
    const fetch = fixtureFetch({}, 503);
    await expect(bundle('import "https://example.test/dependency.js";', { fetch })).rejects.toThrow(
      /https:\/\/example\.test\/dependency\.js \(HTTP 503\)/u,
    );
  });

  it("rejects HTML responses instead of parsing them as modules", async () => {
    const fetch = fixtureFetch({
      "https://example.test/entry.js": new Response("<h1>Oops</h1>", {
        headers: { "Content-Type": "text/html" },
      }),
    });
    await expect(bundle('import "https://example.test/entry.js";', { fetch })).rejects.toThrow(
      /received HTML/u,
    );
  });

  it("revalidates CDN responses in a watch-mode rebuild", async () => {
    let value = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response(`export const value = ${++value};`),
    );
    const buildContext = await context({
      stdin: { contents: 'export * from "https://example.test/entry.js";' },
      bundle: true,
      write: false,
      format: "iife",
      globalName: "result",
      plugins: [CDNImports({ fetch })],
    });
    try {
      const first = await buildContext.rebuild();
      const second = await buildContext.rebuild();
      expect(readBrowserExports(first.outputFiles[0]?.text ?? "")).toMatchObject({ value: 1 });
      expect(readBrowserExports(second.outputFiles[0]?.text ?? "")).toMatchObject({ value: 2 });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await buildContext.dispose();
    }
  });

  it("bundles a real loopback HTTP redirect using the final response URL", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      const url = request.url ?? "";
      requests.push(url);
      if (url === "/entry.js") response.writeHead(302, { Location: "/v1/entry.js" }).end();
      else if (url === "/v1/entry.js") response.end('export { answer } from "./nested.js";');
      else if (url === "/v1/nested.js") response.end("export const answer = 42;");
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const result = await bundle(`export * from "http://127.0.0.1:${port}/entry.js";`);
      expect(readBrowserExports(result)).toMatchObject({ answer: 42 });
      expect(requests).toEqual(["/entry.js", "/v1/entry.js", "/v1/nested.js"]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
