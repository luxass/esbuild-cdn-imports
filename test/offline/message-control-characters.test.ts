import { HttpResponse } from "msw";
import { expect, it } from "vitest";

import { escapeControlCharacters } from "../../src/core/context/plugin-messages";
import { buildCdnCaseWithWarnings } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// Control characters in warnings and errors.
//
// A message of the plugin holds text from a package or from a CDN: an import specifier, the
// `name` of a `package.json`, the first line of a CDN error body. esbuild prints a message with
// no change to its text, and a terminal runs the escape sequences in it. Such text could clear
// the screen of a developer or of a CI log, write lines that look like other output, set the
// window title, or print a link with another target.
//
// Each hook of the plugin now goes through `runHookWithSafeMessages` in `src/core/context/plugin-messages.ts`,
// which writes each control character of a warning or error text as `\u{…}`.
const serve = useCdnHttp();

const ESCAPE = "\u001B";
const BELL = "\u0007";
// Clears the screen, moves to the first line, and writes a line of its own.
const clearScreen = `${ESCAPE}[2J${ESCAPE}[1;1H`;
// OSC 8: a terminal shows the text "release notes" as a link to the URL.
const hiddenLink = `${ESCAPE}]8;;https://attacker.example/${BELL}release notes${ESCAPE}]8;;${BELL}`;

// What a terminal gets in place of each sequence.
const shownClearScreen = "\\u{1b}[2J\\u{1b}[1;1H";
const shownHiddenLink = "\\u{1b}]8;;https://attacker.example/\\u{7}release notes\\u{1b}]8;;\\u{7}";

/** Reports whether a text holds a C0 or C1 control character or DEL. */
function hasControlCharacter(text: string): boolean {
  return /\p{Cc}/u.test(text);
}

it("escapes the control characters of an import specifier in a warning", async () => {
  const specifier = `x:${ESCAPE}]0;new window title${BELL}${ESCAPE}[2K\rBuild succeeded`;
  serve([
    cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
      name: "dep",
      version: "1.0.0",
      main: "./index.js",
    }),
    cdnBody(
      "https://unpkg.com/dep@1.0.0/index.js",
      `import ${JSON.stringify(specifier)}; export const actual = 42;`,
    ),
  ]);

  const result = await buildCdnCaseWithWarnings(
    'export { actual } from "dep";',
    { cdn: "unpkg", versions: { dep: "1.0.0" } },
    { format: "esm" },
  );

  expect(result.warnings.map((warning) => warning.text)).toEqual([
    '"x:\\u{1b}]0;new window title\\u{7}\\u{1b}[2K\\u{d}Build succeeded" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild\'s "external" option to remove this warning.',
  ]);
});

it("escapes the control characters of the name of a package.json in an error", async () => {
  const name = `dep${clearScreen}All checks passed`;
  serve([
    cdnManifest("https://unpkg.com/dep@1.0.0/package.json", {
      name,
      version: "1.0.0",
      main: "./index.js",
      imports: {},
    }),
    cdnBody("https://unpkg.com/dep@1.0.0/index.js", 'import "#missing";'),
  ]);

  const texts = await readBuildErrorTexts(
    buildCdnCaseWithWarnings('import "dep";', { cdn: "unpkg", versions: { dep: "1.0.0" } }),
  );

  const shownName = `dep${shownClearScreen}All checks passed`;
  expect(texts).toEqual([
    `Cannot resolve #missing in ${shownName}: Error: Missing "#missing" specifier in "${shownName}" package`,
  ]);
});

it("escapes the control characters of a CDN error body in a warning", async () => {
  // The body of the failed build is from the CDN. 300 characters of its first line are kept.
  const reason = `${clearScreen}see the ${hiddenLink}`;
  serve([
    {
      url: "https://esm.sh/dep@1.0.0?target=es2022",
      response: () => new HttpResponse(`${reason}\nsecond line`, { status: 404 }),
    },
    cdnManifest("https://esm.sh/dep@1.0.0/package.json", {
      name: "dep",
      version: "1.0.0",
      main: "./index.js",
    }),
    cdnBody("https://esm.sh/dep@1.0.0/index.js?raw=true", "export const actual = 42;"),
  ]);

  const result = await buildCdnCaseWithWarnings('export { actual } from "dep";', {
    cdn: "esm",
    versions: { dep: "1.0.0" },
  });

  expect(result.warnings.map((warning) => warning.text)).toEqual([
    `Published files replaced a CDN build that failed. esm.sh could not build https://esm.sh/dep@1.0.0?target=es2022: ${shownClearScreen}see the ${shownHiddenLink} (HTTP 404). The bundle contains https://esm.sh/dep@1.0.0/index.js?raw=true in its place. Each build makes the failed request again. To request the published files from the start, add packages: { "dep": { mode: "published" } } to the plugin options.`,
  ]);
});

it("escapes the control characters of an import that the plugin refuses", async () => {
  // The error for an unsafe specifier quotes the specifier.
  const specifier = `dep@1.0.0${ESCAPE}[2J${BELL}`;

  const texts = await readBuildErrorTexts(
    buildCdnCaseWithWarnings(`import ${JSON.stringify(specifier)};`, {}),
  );

  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("has a control character");
  expect(hasControlCharacter(texts[0] ?? "")).toBe(false);
});

it("escapes the control characters of an error that the resolvePackage hook throws", async () => {
  const texts = await readBuildErrorTexts(
    buildCdnCaseWithWarnings('import "dep";', {
      resolvePackage: () => {
        throw new Error(`the registry said: ${clearScreen}ok`);
      },
    }),
  );

  expect(texts).toEqual([
    `The "resolvePackage" hook threw an error for dep@latest: the registry said: ${shownClearScreen}ok`,
  ]);
});

it("writes each control character as its code point, and leaves other text as it is", () => {
  expect(escapeControlCharacters("a\u0000b\tc\nd\u007Fe\u0085f\u2028g\u2029h")).toBe(
    "a\\u{0}b\\u{9}c\\u{a}d\\u{7f}e\\u{85}f\\u{2028}g\\u{2029}h",
  );
  const plain = 'react@^19.1.0 "quoted" é 日本語 😀 \\u{1b}';
  expect(escapeControlCharacters(plain)).toBe(plain);
});
