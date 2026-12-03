import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { BuildFailure } from "esbuild";
import { afterEach, beforeEach, expect, it } from "vitest";

import { buildCdnCase, buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// Which files on disk the user's source can make a build read.
//
// The plugin opens two kinds of file itself: the project's `package.json` and the lockfile.
// Their paths come from the options and from the directory of the importing file, never from a
// specifier, a package, or a CDN response. That part is safe.
//
// What the author of a service that bundles code from its users must know is what the plugin
// does not do. `resolveSourceImport` returns `null` for a relative import and for a specifier
// that is no package name, and esbuild then resolves the import on the file system. The plugin
// is no sandbox for the user's source. Whether a file is read depends on esbuild's
// `stdin.resolveDir` and on the entry point, which the service sets. The README section "Use
// in a service that bundles code from its users" has the rules, and
// `service-configuration.test.ts` builds with them.
const serve = useCdnHttp();

let serviceRoot = "";

beforeEach(() => {
  // The layout of a service: its own files, and below them one directory for the user's code.
  serviceRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-review-service-")));
  mkdirSync(join(serviceRoot, "user-code"));
  writeFileSync(join(serviceRoot, "service-secret.txt"), "a secret of the service");
  writeFileSync(
    join(serviceRoot, "package.json"),
    JSON.stringify({ name: "the-service", dependencies: { "internal-sdk": "4.5.6" } }),
  );
});

afterEach(() => {
  rmSync(serviceRoot, { recursive: true, force: true });
});

it("reads no local file for source from stdin without a resolveDir", async () => {
  // What is safe today. esbuild has no directory to resolve a path against.
  const secret = join(serviceRoot, "service-secret.txt");
  const sources = [
    `import text from ${JSON.stringify(secret)};`,
    'import text from "../service-secret.txt";',
    `import text from ${JSON.stringify(`file://${secret}`)};`,
  ];

  for (const source of sources) {
    const failure = await buildCdnCaseWithWarnings(source, {}).then(
      () => undefined,
      (error: unknown) => error as BuildFailure,
    );

    expect(failure?.errors).toHaveLength(1);
    expect(failure?.errors[0]?.text).toMatch(/^Could not resolve "/u);
    // esbuild wrote the error. The plugin left the import to it.
    expect(failure?.errors[0]?.pluginName).toBe("");
  }
});

it("leaves a relative and an absolute path to esbuild, which reads the file when stdin has a resolveDir", async () => {
  const secret = join(serviceRoot, "service-secret.txt");
  const sources = [
    'import text from "../service-secret.txt"; export const actual = text;',
    `import text from ${JSON.stringify(secret)}; export const actual = text;`,
  ];

  for (const source of sources) {
    const result = await buildCdnCase(
      source,
      { packageJson: false },
      { stdin: { contents: source, resolveDir: join(serviceRoot, "user-code") } },
    );

    expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("a secret of the service");
  }
});

it("reads the package.json of the service above the user's directory, and its range selects the version", async () => {
  // `packageJson: true` is the default. The nearest `package.json` at or above the `resolveDir`
  // is the one of the service (`readNearestProjectPackageJson`). The user sees the
  // range that it declares, as the version in the module path of the bundle. Set
  // `packageJson: false` in a service.
  serve([
    cdnManifest("https://unpkg.com/internal-sdk@4.5.6/package.json", {
      name: "internal-sdk",
      version: "4.5.6",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/internal-sdk@4.5.6/index.js", "export const actual = 42;"),
  ]);
  const source = 'export { actual } from "internal-sdk";';

  const result = await buildCdnCase(
    source,
    { cdn: "unpkg" },
    { stdin: { contents: source, resolveDir: join(serviceRoot, "user-code") } },
  );

  expect(Object.keys(result.metafile?.inputs ?? {})).toContain(
    "cdn-imports:https://unpkg.com/internal-sdk@4.5.6/index.js",
  );
});

it("reads a file through a file alias of esbuild, also for source from stdin without a resolveDir", async () => {
  // esbuild behaviour, with the plugin and without it: esbuild resolves the target of an alias
  // in the working directory, and puts the rest of the import behind it as written. The plugin
  // leaves such an import in a file of the user to esbuild. So a service that bundles code
  // from its users must not set `alias` to a file path. For an import in a module from a CDN,
  // and for an alias that names a package, the plugin checks the import itself: see
  // `alias-target-path-escape.test.ts`.
  mkdirSync(join(serviceRoot, "work", "shims"), { recursive: true });
  const source =
    'import text from "react/../../../service-secret.txt"; export const actual = text;';

  const result = await buildCdnCase(
    source,
    { packageJson: false, network: { hosts: "cdn" } },
    { absWorkingDir: join(serviceRoot, "work"), alias: { react: "./shims/react" } },
  );

  expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe("a secret of the service");
});
