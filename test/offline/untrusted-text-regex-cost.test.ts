import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parsePackage } from "cdn-resolve";
import { describe, expect, it } from "vitest";

import {
  findBrowserFileReplacement,
  declaresNoSideEffects,
  selectPackageEntry,
  selectPackageImport,
} from "../../src/core/packages/package-entries";
import type { CdnProvider } from "../../src/core/providers/cdn-provider";
import {
  buildCdnPackageUrl,
  readPlainTextBuildFailureReason,
} from "../../src/core/providers/cdn-provider";
import { esmShProvider } from "../../src/core/providers/esm-sh-provider";
import { jsdelivrProvider } from "../../src/core/providers/jsdelivr-provider";
import { unpkgProvider } from "../../src/core/providers/unpkg-provider";
import { isCdnUrlPath, resolveCdnUrlPath } from "../../src/core/resolve/cdn-module-import-resolver";
import { isRuntimeSchemeImport } from "../../src/core/resolve/import-specifier";
import { findPackageSettings } from "../../src/core/resolve/package-request-plan";
import { createPackageVersionLockfile } from "../../src/core/versions/package-version-lockfile";
import { findReusablePackageVersion } from "../../src/core/versions/package-version-resolver";
import {
  isExactNpmVersion,
  pinSatisfiesRequest,
  readResolvableDependencyRequest,
} from "../../src/core/versions/package-versions";

// The cost of each regular expression in `src/` that runs on text from a specifier, a URL, a
// `package.json`, or a CDN response, and of the libraries that read such text.
//
// Each one takes linear time. Two did not, and both now match without a regular expression:
// - A `packages` key with two or more `*` was a pattern with two or more `.*`, which took
//   quadratic time or worse on a package name that almost matched. The key is from the options,
//   and the name is from the source (`src/core/resolve/package-request-plan.ts`).
// - An entry of the `sideEffects` list of a `package.json` was a pattern with one `.*` for each
//   star. The entry and the file path are both text of the package
//   (`matchesSideEffectsPattern` in `src/core/packages/package-entries.ts`).
//
// The inputs have 200,000 characters, which is what one long import specifier or one small
// response can hold. The time limit is generous: a linear expression needs a few milliseconds.
const LENGTH = 200_000;
const LINEAR_LIMIT_MS = 250;

function repeatTo(text: string, length = LENGTH): string {
  return text.repeat(Math.ceil(length / text.length));
}

function measureMilliseconds(run: () => unknown): number {
  const start = performance.now();
  try {
    run();
  } catch {
    // An input that a function rejects still ran its expressions.
  }
  return performance.now() - start;
}

const encode = (text: string) => new TextEncoder().encode(text);

describe("versions and ranges", () => {
  it.each<[string, () => unknown]>([
    ["an exact version of digits only", () => isExactNpmVersion(repeatTo("1"))],
    [
      "an exact version with a long prerelease that ends in a bad character",
      () => isExactNpmVersion(`1.1.1-${repeatTo("a.")}!`),
    ],
    [
      "an exact version with a long prerelease and build that ends in a bad character",
      () => isExactNpmVersion(`1.1.1-${repeatTo("a-")}+${repeatTo("-a")}!`),
    ],
    [
      "an npm: alias of scope prefixes",
      () => readResolvableDependencyRequest("x", `npm:${repeatTo("@a/")}`),
    ],
    [
      "an npm: alias of @ signs",
      () => readResolvableDependencyRequest("x", `npm:a${repeatTo("@")}`),
    ],
    [
      "a range between long runs of spaces",
      () => readResolvableDependencyRequest("x", `${repeatTo(" ")}x${repeatTo(" ")}`),
    ],
  ])("reads %s in linear time", (_label, run) => {
    expect(measureMilliseconds(run)).toBeLessThan(LINEAR_LIMIT_MS);
  });
});

describe("module URLs of each provider", () => {
  const providers: Array<[string, CdnProvider, string]> = [
    ["esm.sh", esmShProvider, "https://esm.sh"],
    ["jsDelivr", jsdelivrProvider, "https://cdn.jsdelivr.net/npm"],
    ["esm.unpkg.com", unpkgProvider, "https://esm.unpkg.com"],
  ];
  const paths: Array<[string, string]> = [
    ["many @ signs", repeatTo("@a")],
    [
      "a long scope, name, version, and path",
      `@${repeatTo("a")}/${repeatTo("b")}@${repeatTo("1")}/${repeatTo("c/")}`,
    ],
    ["many .mjs endings", `a@1/es2022/${repeatTo(".mjs")}x`],
    ["many .development endings", `a@1/es2022/${repeatTo(".development")}x`],
    ["many /+esm endings", `a@1${repeatTo("/+esm")}x`],
    ["many slashes", `a@1${repeatTo("/")}x`],
    ["a long X- settings segment", `a@1/X-${repeatTo("a")}/es2022/x.mjs`],
    ["many stars", `${repeatTo("*")}@1/x`],
  ];
  const cases = providers.flatMap(([label, provider, base]) =>
    paths.map(([pathLabel, path]): [string, CdnProvider, URL] => [
      `${label}, ${pathLabel}`,
      provider,
      new URL(`${base}/${path}`),
    ]),
  );

  it.each(cases)("reads the URL in linear time: %s", (_label, provider, url) => {
    const elapsed = measureMilliseconds(() => {
      provider.readBuiltPackageUrl(url, url.href);
      provider.readModulePackage(url);
      provider.readBuildFileVariant?.(url);
      provider.readRelativeImportBase?.(url);
      provider.isBuiltModuleUrl(url);
    });

    expect(elapsed).toBeLessThan(LINEAR_LIMIT_MS);
  });
});

describe("paths, specifiers, and package.json fields", () => {
  const jsdelivrBuild = new URL("https://cdn.jsdelivr.net/npm/a@1/+esm");
  it.each<[string, () => unknown]>([
    [
      "a path of slashes in an import",
      () => resolveCdnUrlPath(`./${repeatTo("/")}x`, "https://esm.sh/a@1/x.js"),
    ],
    [
      "a path of dot segments in an import",
      () => resolveCdnUrlPath(`./${repeatTo("a/../")}x`, "https://esm.sh/a@1/x.js"),
    ],
    ["a specifier of dots", () => isCdnUrlPath(repeatTo("."))],
    ["a package path of backslashes", () => buildCdnPackageUrl("esm", `a@1/${repeatTo("\\")}x`)],
    ["a package path of slashes", () => buildCdnPackageUrl("esm", `a@1/${repeatTo("/")}x`)],
    [
      "a package path of dot segments",
      () => buildCdnPackageUrl("esm", `a@1/${repeatTo("x/../")}x`),
    ],
    ["a long URL scheme", () => isRuntimeSchemeImport(repeatTo("a"))],
    [
      "a browser map lookup for a path of slashes",
      () => findBrowserFileReplacement({ name: "a", browser: { x: "y" } }, `./${repeatTo("/")}`),
    ],
    [
      "a browser map target of slashes",
      () =>
        findBrowserFileReplacement({ name: "a", browser: { "./x": `./${repeatTo("/")}y` } }, "./x"),
    ],
    [
      "a main field of slashes",
      () =>
        selectPackageEntry(
          { name: "a", main: `${repeatTo("/")}x` },
          undefined,
          "import-statement",
          {},
        ),
    ],
    [
      "a CDN error body of one long line",
      () => readPlainTextBuildFailureReason(encode(repeatTo("a."))),
    ],
    [
      "a CDN error body of carriage returns",
      () => readPlainTextBuildFailureReason(encode(repeatTo("\r"))),
    ],
    [
      "a jsDelivr stub banner with a long tool name",
      () =>
        jsdelivrProvider.readBuildFailure({
          responseUrl: jsdelivrBuild,
          status: 200,
          contents: encode(`/**\n * Failed to bundle using ${repeatTo("a")}`),
        }),
    ],
    [
      "a jsDelivr stub banner with a long reason of dots",
      () =>
        jsdelivrProvider.readBuildFailure({
          responseUrl: jsdelivrBuild,
          status: 200,
          contents: encode(`/**\n * Failed to bundle using a: ${repeatTo(".")}`),
        }),
    ],
  ])("reads %s in linear time", (_label, run) => {
    expect(measureMilliseconds(run)).toBeLessThan(LINEAR_LIMIT_MS);
  });

  it("reads a lockfile key of 200,000 @ signs in linear time", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cdn-imports-review-regex-"));
    try {
      const packages = { [repeatTo("@")]: "1.0.0", [`@${repeatTo("a/")}`]: "1.0.0" };
      writeFileSync(join(directory, "lock.json"), JSON.stringify({ lockfileVersion: 1, packages }));
      const lockfile = createPackageVersionLockfile({ path: "lock.json", frozen: false });

      const start = performance.now();
      const { error } = await lockfile.startBuild(directory);
      const elapsed = performance.now() - start;

      expect(error).toContain("is not a package name with a tag or range");
      expect(elapsed).toBeLessThan(LINEAR_LIMIT_MS);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("the libraries that read untrusted text", () => {
  // The plugin has no limit on the length of a specifier or of a range, so the time of these
  // calls grows with the input. It grows in a straight line: 800,000 characters of the slowest
  // range took 1.4 seconds in the review, and 100,000 took 0.25 seconds.
  const LIBRARY_LENGTH = 50_000;
  const LIBRARY_LIMIT_MS = 4_000;
  const ranges: Array<[string, string]> = [
    ["digits", repeatTo("1", LIBRARY_LENGTH)],
    ["tabs and digits", repeatTo("\t1", LIBRARY_LENGTH)],
    ["|| signs", repeatTo("||", LIBRARY_LENGTH)],
    ["comparators", repeatTo(">=1.0.0 ", LIBRARY_LENGTH)],
    ["hyphen ranges", repeatTo("1.0.0 - ", LIBRARY_LENGTH)],
    ["carets", repeatTo("^", LIBRARY_LENGTH)],
    ["x segments", repeatTo("x.", LIBRARY_LENGTH)],
  ];

  it.each(ranges)("semver reads a range of %s in linear time", (_label, range) => {
    const elapsed = measureMilliseconds(() => {
      findReusablePackageVersion(["1.0.0", "2.0.0"], range, "cdn-module");
      pinSatisfiesRequest("1.0.0", range);
    });

    expect(elapsed).toBeLessThan(LIBRARY_LIMIT_MS);
  });

  it.each<[string, () => unknown]>([
    ["cdn-resolve parses a specifier of @ signs", () => parsePackage(repeatTo("@"))],
    ["cdn-resolve parses a specifier of scope prefixes", () => parsePackage(repeatTo("@a/"))],
    ["cdn-resolve parses a long name with a line feed", () => parsePackage(`${repeatTo("a")}\n`)],
    [
      "resolve.exports matches a long subpath against a pattern",
      () =>
        selectPackageEntry(
          { name: "a", exports: { "./*": "./*" } },
          `/${repeatTo("a/")}`,
          "import-statement",
          {},
        ),
    ],
    [
      "resolve.exports matches a long specifier against an imports pattern",
      () =>
        selectPackageImport(
          { name: "a", imports: { "#*": "./*" } },
          `#${repeatTo("a")}`,
          "import-statement",
          {},
        ),
    ],
  ])("%s in linear time", (_label, run) => {
    expect(measureMilliseconds(run)).toBeLessThan(LINEAR_LIMIT_MS);
  });

  it("resolve.exports ends with an error, not a crash, for exports nested 100,000 levels deep", () => {
    let nested: unknown = "./x.js";
    for (let level = 0; level < 100_000; level += 1) nested = { import: nested };
    const manifest = { name: "a", exports: { ".": nested } as never };

    expect(() => selectPackageEntry(manifest, undefined, "import-statement", {})).toThrow(
      "Cannot resolve a: RangeError: Maximum call stack size exceeded",
    );
  });
});

describe("a packages key with *", () => {
  it("matches a key with one *, the documented form, in linear time", () => {
    const name = `@scope/${repeatTo("a")}`;

    const elapsed = measureMilliseconds(() => findPackageSettings({ "@scope/*": {} }, name));

    expect(elapsed).toBeLessThan(LINEAR_LIMIT_MS);
  });

  it.each([
    ["two *", "*a*b"],
    ["four *", "*a*a*a*b"],
    ["a literal between each of five *", "*ab*ab*ab*ab*c"],
  ])("matches a key with %s in linear time on a name that almost matches", (_label, key) => {
    // As a regular expression, "*a*b" took 0.7 seconds for 32,000 characters and four times
    // as long for twice the length. "*a*a*a*a*b" took 105 seconds for 300 characters.
    const name = repeatTo("ab").slice(0, -1);

    const elapsed = measureMilliseconds(() => findPackageSettings({ [key]: {} }, name));

    expect(elapsed).toBeLessThan(LINEAR_LIMIT_MS);
  });

  it.each([
    ["@scope/*", "@scope/name", true],
    ["@scope/*", "@scope/", true],
    ["@scope/*", "@other/name", false],
    ["*", "anything", true],
    ["*-plugin", "eslint-plugin", true],
    ["*-plugin", "eslint-plugin-x", false],
    ["a*a", "a", false],
    ["a*a", "aa", true],
    ["*a*b", "xxaxxb", true],
    ["*a*b", "xxbxxa", false],
    ["*a*b", "ab", true],
    ["*ab*ab*", "abab", true],
    ["*ab*ab*", "aba", false],
    ["@babel/*-plugin-*-x", "@babel/a-plugin-b-x", true],
    ["@babel/*-plugin-*-x", "@babel/a-plugin-b-y", false],
    ["a**b", "ab", true],
    ["a.b*", "a.bc", true],
    ["a.b*", "axbc", false],
  ])("matches the key %s against %s: %s", (key, name, matches) => {
    expect(findPackageSettings({ [key]: { mode: "published" } }, name)).toEqual(
      matches ? { mode: "published" } : undefined,
    );
  });
});

describe("an entry of the sideEffects list of a package.json", () => {
  const hasSideEffects = (pattern: string, file: string) =>
    !declaresNoSideEffects({ name: "a", sideEffects: [pattern] }, file);

  it.each([
    ["many directory stars", `${"**/".repeat(200)}x.js`, `${repeatTo("a/", 8000)}y.js`],
    ["many stars in one name", `lib/${"*a".repeat(200)}*b.js`, `lib/${"a".repeat(8000)}.js`],
    ["many double stars", `${"**a".repeat(200)}**b`, "a".repeat(8000)],
    ["many question marks and stars", `${"?*".repeat(200)}!`, "a".repeat(8000)],
    ["a name of 40,000 characters", `${"a".repeat(40_000)}b`, "a".repeat(8000)],
  ])("is matched in a time that grows with the path, for %s", (_label, pattern, file) => {
    // As a regular expression, the time of a pattern with stars grew by a factor of 7 to 8
    // for each star: `lib/*a*a*a*a*a*a*b.js` took 3.5 seconds on a path of 60 characters in
    // the review, so a pattern with 200 stars did not end. A pattern of 40,000 characters was
    // an error of the regular expression compiler. A URL of a file has at most
    // `limits.maxUrlLength` characters, 8,192 by default.
    const elapsed = measureMilliseconds(() => hasSideEffects(pattern, file));

    expect(elapsed).toBeLessThan(LINEAR_LIMIT_MS);
    expect(hasSideEffects(pattern, file)).toBe(false);
  });

  // The pattern as the plugin matched it before, with one regular expression for each entry.
  function matchesAsRegularExpression(pattern: string, packageFile: string): boolean {
    const path = pattern.replace(/^\.\//u, "");
    const glob = path.includes("/") ? path : `**/${path}`;
    const source = glob
      .split(/(\*\*\/|\*\*|\*|\?)/u)
      .map((part) => {
        if (part === "**/") return "(?:.*/)?";
        if (part === "**") return ".*";
        if (part === "*") return "[^/]*";
        if (part === "?") return "[^/]";
        return part.replace(/[\\^$.+()[\]{}|]/gu, "\\$&");
      })
      .join("");
    return new RegExp(`^${source}$`, "u").test(packageFile);
  }

  /** Lists each text of up to `length` parts from `parts`. */
  function listTexts(parts: string[], length: number): string[] {
    let texts = [""];
    const all = [""];
    for (let size = 1; size <= length; size += 1) {
      texts = texts.flatMap((text) => parts.map((part) => text + part));
      all.push(...texts);
    }
    return all;
  }

  it("gives the answer of the regular expression for each short pattern and path", () => {
    const patterns = listTexts(["a", "b.js", "/", "*", "**", "?", "./"], 4).filter(
      (pattern) => pattern !== "",
    );
    const files = listTexts(["a", "b.js", "/", "."], 4);
    let compared = 0;
    for (const pattern of patterns) {
      for (const file of files) {
        if (hasSideEffects(pattern, file) !== matchesAsRegularExpression(pattern, file)) {
          expect.fail(
            `The pattern ${JSON.stringify(pattern)} and the file ${JSON.stringify(file)}`,
          );
        }
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(900_000);
  });

  it.each([
    ["./src/polyfill.js", "src/polyfill.js", true],
    ["./src/polyfill.js", "lib/src/polyfill.js", false],
    ["*.css", "dist/theme/dark.css", true],
    ["polyfill.js", "deep/down/polyfill.js", true],
    ["./polyfills/*.js", "polyfills/a.js", true],
    ["./polyfills/*.js", "polyfills/deep/a.js", false],
    ["setup/**/*.js", "setup/a.js", true],
    ["setup/**/*.js", "setup/x/y/a.js", true],
    ["setup/**/*.js", "other/setup/a.js", false],
    ["lib/file?.js", "lib/file1.js", true],
    ["lib/file?.js", "lib/file/.js", false],
    ["dist/**", "dist/a/b.js", true],
  ])("matches the entry %s against %s: %s", (pattern, file, matches) => {
    expect(hasSideEffects(pattern, file)).toBe(matches);
  });
});
