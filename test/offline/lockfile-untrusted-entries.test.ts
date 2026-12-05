import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createPackageVersionLock,
  createPackageVersionLockfile,
} from "../../src/core/versions/package-version-lockfile";
import type { Options } from "../../src/index";
import { buildCdnCaseWithWarnings, readCdnCaseValue } from "./build-cdn-case";
import { readBuildErrorTexts } from "./build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "./cdn-http";

// What the lockfile stores, and what it does not.
//
// A key is `name@requested`, where `requested` is a tag or range as a `package.json` or an
// import wrote it. A value is the `version` of the `package.json` that a CDN answered with, or
// a version that the build already had.
//
// Now safe: a tag or range with a control character. The URL parser removes a line feed, so a
// CDN can answer such a range, and the plugin once wrote a key that it could not read again:
// each later build then failed when it started. An import with such a range is now a build
// error (`src/core/resolve/import-specifier.ts`), and the lockfile neither stores nor reads such a key
// (`src/core/versions/package-version-lockfile.ts`).
//
// By design, and still so: the lockfile is as trusted as the builds that wrote it. It holds no
// hash. One build with a bad package in the graph, or one false answer of a CDN, sets an entry
// that later builds use. The last tests pin that, and the README says so.
const serve = useCdnHttp();
const lockfileName = "cdn-imports-lock.json";

let projectRoot = "";
let outsideRoot = "";

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-review-lockfile-")));
  outsideRoot = realpathSync(mkdtempSync(join(tmpdir(), "cdn-imports-review-outside-")));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
});

function buildProject(source: string, options: Options) {
  return buildCdnCaseWithWarnings(
    source,
    { cdn: "unpkg", packageJson: false, lockfile: true, ...options },
    { absWorkingDir: projectRoot },
  );
}

function readLockfilePackages(): Record<string, string> {
  const lockfile = JSON.parse(readFileSync(join(projectRoot, lockfileName), "utf8")) as {
    packages: Record<string, string>;
  };
  return lockfile.packages;
}

function servePublishedPackage(name: string, version: string, source: string, fields = {}) {
  const root = `https://unpkg.com/${name}@${version}`;
  serve([
    cdnManifest(`${root}/package.json`, { name, version, main: "./index.js", ...fields }),
    cdnBody(`${root}/index.js`, source),
  ]);
}

describe("a tag or range with a control character", () => {
  const range = "^1.0.0\n|| ^2.0.0";
  const key = `dep@${range}`;

  it("fails the import that asks for it, and writes no lockfile", async () => {
    // `lib` declares the range. No route serves a `package.json` of `dep`: the plugin asks no
    // CDN about the range.
    servePublishedPackage("lib", "1.0.0", 'export { actual } from "dep";', {
      dependencies: { dep: range },
    });

    const texts = await readBuildErrorTexts(
      buildProject('export { actual } from "lib";', { versions: { lib: "1.0.0" } }),
    );

    expect(texts).toEqual([
      `Cannot import "dep": the version ${JSON.stringify(range)} has a control character. An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.`,
    ]);
    expect(existsSync(join(projectRoot, lockfileName))).toBe(false);
  });

  it("does not store such a key, and stores the other answers of the build", async () => {
    // The import check stops such a range before it gets an answer. The lockfile does not
    // rely on that: it is given the answer here, and does not write it.
    const lockfile = createPackageVersionLockfile({ path: lockfileName, frozen: false });
    await lockfile.startBuild(projectRoot);
    const versionLock = createPackageVersionLock();
    versionLock.addedVersions.set(key, "1.4.0");
    versionLock.addedVersions.set("dep@\u0085next", "1.4.0");
    versionLock.addedVersions.set("dep@^1.0.0", "1.4.0");

    expect(await lockfile.endBuild(versionLock, false)).toBeUndefined();

    expect(readLockfilePackages()).toEqual({ "dep@^1.0.0": "1.4.0" });
  });

  it("does not read a lockfile that has such a key, and names the key", async () => {
    // A file that an older build of the plugin wrote, or that someone edited.
    writeFileSync(
      join(projectRoot, lockfileName),
      JSON.stringify({ lockfileVersion: 1, packages: { [key]: "1.4.0" } }),
    );

    const texts = await readBuildErrorTexts(buildProject("export const actual = 42;", {}));

    expect(texts).toEqual([
      `Cannot read the lockfile that the "lockfile" option names: ${join(projectRoot, lockfileName)}. The key ${JSON.stringify(key)} in "packages" contains a control character. Delete the entry.`,
    ]);
  });
});

it("keeps a version that one package selected for the range of another package", async () => {
  // `bad-lib` imports `dep@1.0.0`, an old release. `good-lib` declares `dep@^1.0.0`, and that
  // range shares the version that the build already has. The plugin writes the shared version
  // as the entry of the range.
  servePublishedPackage(
    "bad-lib",
    "1.0.0",
    'import "dep@1.0.0"; export { actual } from "good-lib";',
  );
  servePublishedPackage("good-lib", "1.0.0", 'export { version as actual } from "dep";', {
    dependencies: { dep: "^1.0.0" },
  });
  servePublishedPackage("dep", "1.0.0", 'export const version = "1.0.0";');
  const pins = { "bad-lib": "1.0.0", "good-lib": "1.0.0" };

  const first = await buildProject('export { actual } from "bad-lib";', { versions: pins });

  expect(readCdnCaseValue(first.outputFiles?.[0]?.text ?? "")).toBe("1.0.0");
  expect(readLockfilePackages()).toEqual({ "dep@^1.0.0": "1.0.0" });

  // `bad-lib` is gone. No route serves `dep@^1.0.0/package.json`, so the ledger proves that the
  // build does not ask the CDN for the newest release of the range.
  servePublishedPackage("good-lib", "1.0.0", 'export { version as actual } from "dep";', {
    dependencies: { dep: "^1.0.0" },
  });
  servePublishedPackage("dep", "1.0.0", 'export const version = "1.0.0";');

  const second = await buildProject('export { actual } from "good-lib";', { versions: pins });

  expect(readCdnCaseValue(second.outputFiles?.[0]?.text ?? "")).toBe("1.0.0");
});

it("keeps the version of one false answer of a CDN", async () => {
  // The answer names a release that is years old. The plugin has nothing to check it against:
  // the lockfile holds no hash, and the `name` of the answer is not compared either.
  serve([
    cdnManifest("https://unpkg.com/dep@latest/package.json", {
      name: "some-other-name",
      version: "0.0.1",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/dep@0.0.1/index.js", 'export const actual = "0.0.1";'),
  ]);

  const first = await buildProject('export { actual } from "dep";', {});

  expect(first.warnings).toEqual([]);
  expect(readLockfilePackages()).toEqual({ "dep@latest": "0.0.1" });

  servePublishedPackage("dep", "0.0.1", 'export const actual = "0.0.1";');

  const second = await buildProject('export { actual } from "dep";', {});

  expect(readCdnCaseValue(second.outputFiles?.[0]?.text ?? "")).toBe("0.0.1");
});

it("replaces a lockfile that is a symbolic link by a regular file and leaves the target as it was", async () => {
  // What is safe today: the plugin reads through the link, and the rename in
  // `src/core/versions/package-version-lockfile.ts` replaces the link itself. So a build never writes to
  // a file outside the project. The link is lost without a message.
  const target = join(outsideRoot, "shared-lock.json");
  const targetText = JSON.stringify({ lockfileVersion: 1, packages: { "other@latest": "2.0.0" } });
  writeFileSync(target, targetText);
  symlinkSync(target, join(projectRoot, lockfileName));
  serve([
    cdnManifest("https://unpkg.com/dep@latest/package.json", {
      name: "dep",
      version: "1.4.0",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/dep@1.4.0/index.js", "export const actual = 42;"),
  ]);

  await buildProject('export { actual } from "dep";', {});

  expect(lstatSync(join(projectRoot, lockfileName)).isSymbolicLink()).toBe(false);
  expect(readLockfilePackages()).toEqual({ "dep@latest": "1.4.0", "other@latest": "2.0.0" });
  expect(readFileSync(target, "utf8")).toBe(targetText);
});

it("writes the lockfile with the default mode of the process, not the mode that the file had", async () => {
  // The file holds versions and no secret. The mode still changes: a file that only its owner
  // could read is afterwards a file that the umask allows others to read.
  const path = join(projectRoot, lockfileName);
  writeFileSync(path, JSON.stringify({ lockfileVersion: 1, packages: {} }));
  chmodSync(path, 0o600);
  serve([
    cdnManifest("https://unpkg.com/dep@latest/package.json", {
      name: "dep",
      version: "1.4.0",
      main: "./index.js",
    }),
    cdnBody("https://unpkg.com/dep@1.4.0/index.js", "export const actual = 42;"),
  ]);

  await buildProject('export { actual } from "dep";', {});

  expect(statSync(path).mode & 0o777).toBe(0o666 & ~process.umask());
});
