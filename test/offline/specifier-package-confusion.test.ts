import { describe, expect, it } from "vitest";

import { describeUnsafePackageRequest } from "../../src/core/resolve/import-specifier";
import type { Options, PackageResolveRequest } from "../../src/index";
import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrors, readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// An import of a package names that package, a version, and a file of it, and nothing else.
//
// The plugin reads the package name from the specifier and applies `versions`, `packages`,
// `exclude`, and the `resolvePackage` hook to that name. The version and the subpath then go
// into a URL. Before the check in `src/core/resolve/import-specifier.ts`, a subpath with `..`, a
// version with backslashes, and a `?` in either one made the plugin request another package,
// another path on the CDN, or a CDN build with settings that the options did not set, while
// the hook was told the name in the specifier. Now such an import is a build error, and the
// check runs in front of the hook (`src/core/resolve/npm-package-resolver.ts`).
//
// The strict ledger proves that the plugin requests nothing for such an import.
const serve = useCdnHttp();

const advice =
  'An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.';

/** A `resolvePackage` hook that allows one package name and records what it was asked. */
function allowOnly(allowedName: string) {
  const requests: Array<Pick<PackageResolveRequest, "name" | "version" | "subpath">> = [];
  const resolvePackage: Options["resolvePackage"] = ({ name, version, subpath }) => {
    requests.push({ name, version, subpath });
    if (name !== allowedName) throw new Error(`The package ${name} is not allowed.`);
  };
  return { requests, resolvePackage };
}

describe("an import in the user's source", () => {
  it.each([
    [
      "a subpath with a .. segment",
      "allowed/../evil@6.6.6/x.js",
      'the path "/../evil@6.6.6/x.js" has a ".." segment',
    ],
    [
      "a subpath with encoded dots",
      "allowed/%2e%2e/evil@6.6.6/x.js",
      'the path "/%2e%2e/evil@6.6.6/x.js" has an encoded dot, slash, or backslash',
    ],
    [
      "a subpath with an encoded slash",
      "allowed/..%2Fevil@6.6.6/x.js",
      'the path "/..%2Fevil@6.6.6/x.js" has an encoded dot, slash, or backslash',
    ],
    [
      "a subpath with a backslash",
      "allowed/..\\evil@6.6.6/x.js",
      'the path "/..\\\\evil@6.6.6/x.js" has a backslash',
    ],
    ["a subpath with a query", "allowed/index.js?raw", 'the path "/index.js?raw" has a "?"'],
    ["a subpath with a fragment", "allowed/index.js#x", 'the path "/index.js#x" has a "#"'],
    [
      "a version with backslashes",
      "allowed@1.0.0\\..\\evil@6.6.6",
      'the version "1.0.0\\\\..\\\\evil@6.6.6" has a backslash',
    ],
    [
      "a version with a query",
      "allowed@1.0.0?alias=scheduler:evil&deps=evil@6.6.6",
      'the version "1.0.0?alias=scheduler:evil&deps=evil@6.6.6" has a "?"',
    ],
    [
      "a version with a line feed",
      "allowed@^1.0.0\n|| ^2.0.0",
      'the version "^1.0.0\\n|| ^2.0.0" has a control character',
    ],
    ["a name that is ..", "../x", undefined],
    ["a scope that is ..", "@../x", 'the package name is ".."'],
  ])("is a build error for %s, and the hook is not asked", async (_label, specifier, reason) => {
    const hook = allowOnly("allowed");
    // No `versions` pin: a pin replaces the version of the import, and with it the unsafe text.
    const build = buildCdnCaseWithWarnings(`import ${JSON.stringify(specifier)};`, {
      cdn: "unpkg",
      resolvePackage: hook.resolvePackage,
    });

    const errors = await readBuildErrors(build);

    expect(hook.requests).toEqual([]);
    expect(errors).toHaveLength(1);
    if (reason === undefined) {
      // A specifier that starts with "." is a relative import, which the plugin leaves to esbuild.
      expect(errors[0]?.pluginName).toBe("");
      return;
    }
    expect(errors[0]?.text).toBe(
      `Cannot import ${JSON.stringify(specifier)}: ${reason}. ${advice}`,
    );
    expect(errors[0]?.location).toMatchObject({ file: "<stdin>", line: 1 });
    expect(errors[0]?.notes).toEqual([]);
  });

  it.each([
    ["esm.sh, as a CDN build", { cdn: "esm" }],
    ["jsDelivr, as a CDN build", { cdn: "jsdelivr" }],
    ["jsDelivr, as published files", { cdn: "jsdelivr", mode: "published" }],
    ["esm.unpkg.com, as a CDN build", { cdn: "unpkg", mode: "cdn-build" }],
    ["a require() call", { cdn: "esm" }],
  ] as const)("is the same error on %s", async (label, options) => {
    const source =
      label === "a require() call"
        ? 'require("allowed/../evil@6.6.6/x.js");'
        : 'import "allowed/../evil@6.6.6/x.js";';

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings(source, { ...options, versions: { allowed: "1.0.0" } }),
    );

    expect(texts).toEqual([
      `Cannot import "allowed/../evil@6.6.6/x.js": the path "/../evil@6.6.6/x.js" has a ".." segment. ${advice}`,
    ]);
  });

  it("uses the versions pin in place of an unsafe version in the import", async () => {
    // The pin wins over the version of an import, so the text after "@" is not requested.
    serve([
      cdnManifest("https://unpkg.com/allowed@1.0.0/package.json", {
        name: "allowed",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/allowed@1.0.0/index.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase(
      'export { actual } from "allowed@9.9.9\\\\..\\\\evil@6.6.6";',
      {
        cdn: "unpkg",
        versions: { allowed: "1.0.0" },
      },
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });

  it("still tells the hook a request with a normal version and subpath", async () => {
    const hook = allowOnly("allowed");
    serve([
      cdnManifest("https://unpkg.com/allowed@1.0.0/package.json", {
        name: "allowed",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/allowed@1.0.0/lib/x.y.js", "export const actual = 42;"),
    ]);

    const result = await buildCdnCase('export { actual } from "allowed@1.0.0/lib/x.y.js";', {
      cdn: "unpkg",
      resolvePackage: hook.resolvePackage,
    });

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
    expect(hook.requests).toEqual([{ name: "allowed", version: "1.0.0", subpath: "/lib/x.y.js" }]);
  });

  it("requests a URL with a query when the import is the full URL", async () => {
    // What the error advises. A URL import is not a package request: `network.hosts` decides it.
    const url = "https://esm.sh/react@19.1.0?dev&target=es2022";
    serve([cdnBody(url, "export const actual = 42;")]);

    const result = await buildCdnCase(`export { actual } from ${JSON.stringify(url)};`, {});

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(42);
  });
});

describe("an import in a module from a CDN", () => {
  it("is a build error for a bare import with a .. segment in a published file", async () => {
    serve([
      cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
      }),
      cdnBody("https://unpkg.com/dep@1.0.0/index.js", 'import "react/../evil@6.6.6/x.js";'),
    ]);

    const errors = await readBuildErrors(
      buildCdnCaseWithWarnings('import "dep";', { cdn: "unpkg", versions: { dep: "1.0.0" } }),
    );

    expect(errors.map((error) => error.text)).toEqual([
      `Cannot import "react/../evil@6.6.6/x.js": the path "/../evil@6.6.6/x.js" has a ".." segment. ${advice}`,
    ]);
    expect(errors[0]?.location?.file).toBe("cdn-imports:https://unpkg.com/dep@1.0.0/index.js");
  });

  it("is a build error for a range with backslashes that a package.json declares", async () => {
    // Before the check, this range read the `package.json` of another package, and on jsDelivr
    // one of a GitHub repository, and the plugin took it for the one of `react`.
    serve([
      cdnManifest("https://cdn.jsdelivr.net/npm/dep@1.0.0/package.json", {
        name: "dep",
        version: "1.0.0",
        main: "./index.js",
        dependencies: { react: "1.0.0\\..\\..\\..\\gh\\attacker\\repo@main" },
      }),
      cdnBody("https://cdn.jsdelivr.net/npm/dep@1.0.0/index.js", 'import "react";'),
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', {
        cdn: "jsdelivr",
        mode: "published",
        versions: { dep: "1.0.0" },
      }),
    );

    expect(texts).toEqual([
      `Cannot import "react": the version "1.0.0\\\\..\\\\..\\\\..\\\\gh\\\\attacker\\\\repo@main" has a backslash. ${advice}`,
    ]);
  });

  it("is a build error for an encoded slash in the version of a URL in a CDN build", async () => {
    // A provider decodes the version of such a URL, so `%2F` would become a slash in the URL
    // of the `package.json` request.
    serve([
      cdnBody(
        "https://esm.sh/dep@1.0.0?target=es2022",
        'export * from "/react@1.0.0%2F..%2Fevil@6.6.6?target=es2022";',
      ),
    ]);

    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "dep";', { cdn: "esm", versions: { dep: "1.0.0" } }),
    );

    expect(texts).toEqual([
      `Cannot import "react": the version "1.0.0/../evil@6.6.6" has a slash. ${advice}`,
    ]);
  });
});

describe("a version that the resolvePackage hook returns", () => {
  it("is checked like a version in an import", async () => {
    const texts = await readBuildErrorTexts(
      buildCdnCaseWithWarnings('import "react";', {
        cdn: "unpkg",
        resolvePackage: () => ({ version: "19.1.0?raw" }),
      }),
    );

    expect(texts).toEqual([`Cannot import "react": the version "19.1.0?raw" has a "?". ${advice}`]);
  });
});

describe("the check", () => {
  it.each([
    { name: "react", version: "19.1.0", subpath: "" },
    { name: "react", version: "^19.1.0 || >=18.2.0 <19", subpath: "/jsx-runtime" },
    { name: "@scope/name", version: "latest", subpath: "/dist/a.b/index.min.js" },
    { name: "react", version: "19.1.0-canary.1+build.5", subpath: "/" },
    // A "." segment and three dots are names of the same package.
    { name: "pkg", version: "1.x", subpath: "/./lib/.../x%20y.js" },
    { name: "..pkg", version: "*", subpath: "/..hidden/file..js" },
  ])("accepts $name@$version$subpath", (request) => {
    expect(describeUnsafePackageRequest(request, request.name)).toBeUndefined();
  });

  it.each([
    [
      { name: "pkg", version: "1.0.0", subpath: "/a/%2E%2E/b" },
      "an encoded dot, slash, or backslash",
    ],
    [{ name: "pkg", version: "1.0.0", subpath: "/a%5Cb" }, "an encoded dot, slash, or backslash"],
    [{ name: "pkg", version: "1.0.0", subpath: "/a\tb" }, "a control character"],
    [{ name: "pkg", version: "1.0.0%2f..", subpath: "" }, "an encoded dot, slash, or backslash"],
    [{ name: "pkg", version: "1.0.0#x", subpath: "" }, 'a "#"'],
    [{ name: "pkg", version: "1.0.0", subpath: "/a/.." }, 'a ".." segment'],
  ])("rejects %j", (request, reason) => {
    expect(describeUnsafePackageRequest(request, "pkg")).toContain(` has ${reason}. `);
  });
});
