import { describe, expect, it } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// Each case reproduces, with synthetic packages, a failure that a live run of popular
// libraries found. The comment names the library that showed it.
const serve = useCdnHttp();
const unpkg = "https://unpkg.com";
const npm = "https://cdn.jsdelivr.net/npm";
const esm = "https://esm.sh";

function valueOf(result: Awaited<ReturnType<typeof buildCdnCase>>) {
  return readCdnCaseValue(result.outputFiles?.[0]?.text ?? "");
}

function warningsOf(result: Awaited<ReturnType<typeof buildCdnCaseWithWarnings>>) {
  return result.warnings.map(({ text }) => text);
}

function rawPackage(id: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  const [name, version] = id.split("@") as [string, string];
  return [
    cdnManifest(`${unpkg}/${id}/package.json`, { name, version, ...manifest }),
    ...Object.entries(files).map(([file, source]) => cdnBody(`${unpkg}/${id}/${file}`, source)),
  ];
}

describe("a relative path with a doubled slash", () => {
  // whatwg-url@5 (through node-fetch@2) requires ".//URL-impl.js".
  it.each([
    { specifier: ".//impl.js", file: "lib/impl.js" },
    { specifier: "..//shared//impl.js", file: "shared/impl.js" },
  ])("requests $file for require($specifier)", async ({ specifier, file }) => {
    serve(
      rawPackage(
        "pkg@1.0.0",
        { main: "./lib/index.js" },
        {
          "lib/index.js": `module.exports = require(${JSON.stringify(specifier)});`,
          [file]: "module.exports = { actual: 42 };",
        },
      ),
    );
    const result = await buildCdnCase(
      'export const actual = require("pkg@1.0.0").actual;',
      { cdn: "unpkg" },
      { platform: "node" },
    );
    expect(valueOf(result)).toBe(42);
  });

  it("keeps the slashes of a query string", async () => {
    const entry = `${unpkg}/fixture/entry.mjs`;
    serve([
      cdnBody(entry, 'export { actual } from "./child.mjs?source=a//b";'),
      cdnBody(`${unpkg}/fixture/child.mjs?source=a//b`, "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(`export { actual } from "${entry}";`, { cdn: "unpkg" });
    expect(valueOf(result)).toBe(42);
  });

  it("keeps a protocol-relative URL as written", async () => {
    const entry = `${unpkg}/fixture/entry.mjs`;
    serve([
      cdnBody(entry, 'export { actual } from "//cdn.example.test/lib//child.mjs";'),
      cdnBody("https://cdn.example.test/lib//child.mjs", "export const actual = 42;"),
    ]);
    const result = await buildCdnCase(`export { actual } from "${entry}";`, { cdn: "unpkg" });
    expect(valueOf(result)).toBe(42);
  });
});

describe("legacy entry fields off the browser platform", () => {
  const dual = { main: "./lib/index.js", module: "./lib/index.mjs" };

  // mri and graphql: an import chose "module" and a require() chose "main", so the bundle
  // held two copies with separate state.
  it("gives an import and a require() of one package the same file on Node", async () => {
    serve(rawPackage("pkg@1.0.0", dual, { "lib/index.js": "exports.state = { count: 0 };" }));
    const result = await buildCdnCase(
      `import { state } from "pkg@1.0.0";
       require("pkg@1.0.0").state.count = 42;
       export const actual = state.count;`,
      { cdn: "unpkg" },
      { platform: "node" },
    );
    expect(valueOf(result)).toBe(42);
  });

  it("still prefers module for an import in a browser build", async () => {
    serve(rawPackage("pkg@1.0.0", dual, { "lib/index.mjs": "export const actual = 42;" }));
    const result = await buildCdnCase('export { actual } from "pkg@1.0.0";', { cdn: "unpkg" });
    expect(valueOf(result)).toBe(42);
  });

  it("follows the build's mainFields option when it is set", async () => {
    serve(rawPackage("pkg@1.0.0", dual, { "lib/index.mjs": "export const actual = 42;" }));
    const result = await buildCdnCase(
      'export { actual } from "pkg@1.0.0";',
      { cdn: "unpkg" },
      { platform: "node", mainFields: ["module", "main"] },
    );
    expect(valueOf(result)).toBe(42);
  });
});

describe("a versions pin that an importer's own range excludes", () => {
  const appSource = `
    import { major as app } from "styles";
    import { major as wrapped } from "wrap";
    export const actual = [app, wrapped];
  `;
  const styles = (version: string) =>
    rawPackage(
      `styles@${version}`,
      { main: "./index.js" },
      {
        "index.js": `exports.major = ${Number.parseInt(version, 10)};`,
      },
    );

  // wrap-ansi@7 depends on ansi-styles@^4 while the app pins ansi-styles 6.
  it("keeps the declared range of a dependency and warns once", async () => {
    serve([
      ...styles("6.2.1"),
      ...rawPackage(
        "wrap@7.0.0",
        { main: "./index.js", dependencies: { styles: "^4.0.0" } },
        {
          "index.js": 'exports.major = require("styles").major + require("./other.js").major;',
          "other.js": 'exports.major = require("styles").major - 4;',
        },
      ),
      cdnManifest(new URL(`${unpkg}/styles@^4.0.0/package.json`).href, {
        name: "styles",
        version: "4.3.0",
        main: "./index.js",
      }),
      cdnBody(`${unpkg}/styles@4.3.0/index.js`, "exports.major = 4;"),
    ]);
    const result = await buildCdnCaseWithWarnings(appSource, {
      cdn: "unpkg",
      versions: { styles: "6.2.1", wrap: "7.0.0" },
    });
    expect(valueOf(result)).toEqual([6, 4]);
    expect(warningsOf(result)).toEqual([
      expect.stringMatching(/pins styles to 6\.2\.1, but wrap depends on styles@\^4\.0\.0/u),
    ]);
  });

  it.each(["^6.1.0", "^6.3.0", ">=4.0.0"])(
    "applies the pin when the dependency range %s allows its major version",
    async (range) => {
      serve([
        ...styles("6.2.1"),
        ...rawPackage(
          "wrap@9.0.0",
          { main: "./index.js", dependencies: { styles: range } },
          {
            "index.js": 'exports.major = require("styles").major;',
          },
        ),
      ]);
      const result = await buildCdnCase(appSource, {
        cdn: "unpkg",
        versions: { styles: "6.2.1", wrap: "9.0.0" },
      });
      expect(valueOf(result)).toEqual([6, 6]);
    },
  );

  it("applies the pin to a peer dependency whatever range it declares", async () => {
    serve([
      ...styles("6.2.1"),
      ...rawPackage(
        "wrap@7.0.0",
        { main: "./index.js", peerDependencies: { styles: "^4.0.0" } },
        {
          "index.js": 'exports.major = require("styles").major;',
        },
      ),
    ]);
    const result = await buildCdnCase(appSource, {
      cdn: "unpkg",
      versions: { styles: "6.2.1", wrap: "7.0.0" },
    });
    expect(valueOf(result)).toEqual([6, 6]);
  });

  it.each([
    {
      provider: "jsdelivr",
      lib: `${npm}/lib@1.0.0/+esm`,
      emitted: "/npm/styles@4.3.0/+esm",
      // jsDelivr's URL names an exact version on another major line than the pin, so the plugin
      // asks what the library declares. Its range excludes the pinned version.
      manifests: [
        cdnManifest(`${npm}/lib@1.0.0/package.json`, {
          name: "lib",
          version: "1.0.0",
          dependencies: { styles: "^4.0.0" },
        }),
      ],
      requested: `${npm}/styles@4.3.0/+esm`,
    },
    {
      provider: "esm",
      lib: `${esm}/lib@1.0.0?target=es2022`,
      emitted: "/styles@^4.0.0?target=es2022",
      // The range keeps its major version, and the module ID names the exact version in it.
      manifests: [
        cdnManifest(new URL(`${esm}/styles@^4.0.0/package.json`).href, {
          name: "styles",
          version: "4.3.0",
        }),
      ],
      requested: `${esm}/styles@4.3.0?target=es2022`,
    },
  ] as const)(
    "keeps the version of $emitted in a $provider build and warns",
    async ({ provider, lib, emitted, manifests, requested }) => {
      serve([
        cdnBody(lib, `export { actual } from "${emitted}";`),
        ...manifests,
        cdnBody(requested, "export const actual = 42;"),
      ]);
      const result = await buildCdnCaseWithWarnings('export { actual } from "lib";', {
        cdn: provider,
        versions: { lib: "1.0.0", styles: "6.2.1" },
      });
      expect(valueOf(result)).toBe(42);
      expect(warningsOf(result)).toEqual([
        expect.stringContaining('"versions" pins styles to 6.2.1, but a module built by the CDN'),
      ]);
    },
  );
});
