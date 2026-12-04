import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { PackageVersionLock } from "./package-version-lock";
import { createPackageVersionLock } from "./package-version-lock";
import { isExactNpmVersion } from "./package-versions";

/** The file name that `lockfile: true` uses, in esbuild's `absWorkingDir` or the current directory. */
export const DEFAULT_PACKAGE_VERSION_LOCKFILE_NAME = "cdn-imports-lock.json";

/** The only `lockfileVersion` that this version of the plugin reads and writes. */
const PACKAGE_VERSION_LOCKFILE_VERSION = 1;

// A key is a package name, with or without a scope, then `@` and a tag or range.
const PACKAGE_VERSION_LOCKFILE_KEY = /^(?:@[^/@]+\/)?[^/@]+@.+$/u;

// A tag or range is text from a `package.json` or from an import. The URL parser removes a tab
// and a line feed, so such text can get an answer from a CDN. No tag or range of npm holds a
// control character, so the lockfile neither stores nor reads a key that has one.
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Reports whether the lockfile can hold this key: a package name with a tag or range, and no control character. */
function isPackageVersionLockfileKey(key: string): boolean {
  return PACKAGE_VERSION_LOCKFILE_KEY.test(key) && !CONTROL_CHARACTER.test(key);
}

// How often a write starts again because another process changed the lockfile in between.
const LOCKFILE_WRITE_ATTEMPTS = 3;

/** The object form of the `lockfile` option, which also has `frozen`. */
export interface LockfileOptions {
  /**
   * The path of the lockfile. A relative path starts at esbuild's `absWorkingDir`, or at the
   * current directory.
   * @default "cdn-imports-lock.json"
   */
  path?: string;

  /**
   * For CI: a tag or range that has no entry in the lockfile is a build error, and the plugin
   * never writes the file.
   * @default false
   */
  frozen?: boolean;
}

const LOCKFILE_OPTION_KEYS = ["path", "frozen"];

/** The `lockfile` option with its defaults applied. */
export interface PackageVersionLockfileSettings {
  /** As the user wrote it. A relative path starts at esbuild's `absWorkingDir`, or at the current directory. */
  path: string;
  /** A tag or range without an entry fails the build, and the file is never written. */
  frozen: boolean;
}

/**
 * Checks the `lockfile` option and applies its defaults; `undefined` means that the build uses
 * no lockfile. Throws an error that names the setting when a value is not valid: a misspelled
 * key, such as "freeze", would otherwise leave a CI build free to ask the CDNs, and an empty
 * path would name the working directory.
 */
export function resolvePackageVersionLockfileSettings(
  lockfile: unknown,
): PackageVersionLockfileSettings | undefined {
  if (lockfile === undefined || lockfile === false) return undefined;
  if (lockfile === true) return { path: DEFAULT_PACKAGE_VERSION_LOCKFILE_NAME, frozen: false };
  if (typeof lockfile === "string" && lockfile !== "") return { path: lockfile, frozen: false };
  if (typeof lockfile !== "object" || lockfile === null || Array.isArray(lockfile)) {
    throw new Error(
      `Unknown lockfile setting in the "lockfile" option: ${JSON.stringify(lockfile)}. Use true, false, the path of the lockfile, or an object with "path" and "frozen".`,
    );
  }
  const unknownKey = Object.keys(lockfile).find((key) => !LOCKFILE_OPTION_KEYS.includes(key));
  if (unknownKey !== undefined) {
    throw new Error(
      `Unknown key in the "lockfile" option: ${JSON.stringify(unknownKey)}. Use "path", "frozen".`,
    );
  }
  const { path, frozen } = lockfile as { path?: unknown; frozen?: unknown };
  if (path !== undefined && (typeof path !== "string" || path === "")) {
    throw new Error(
      `Unknown path in the "lockfile.path" option: ${JSON.stringify(path)}. Use the path of the lockfile, such as "cdn-imports-lock.json".`,
    );
  }
  if (frozen !== undefined && typeof frozen !== "boolean") {
    throw new Error(
      `Unknown frozen setting in the "lockfile.frozen" option: ${JSON.stringify(frozen)}. Use true or false.`,
    );
  }
  return { path: path ?? DEFAULT_PACKAGE_VERSION_LOCKFILE_NAME, frozen: frozen ?? false };
}

/** Reads the lockfile when a build starts and adds the build's answers to it when the build ends, for one plugin `setup` call. */
export interface PackageVersionLockfile {
  /**
   * Reads the lockfile, relative to `workingDirectory`, and gives the version table that the
   * new build starts with. A file that does not exist is a lockfile with no entries. `error` is
   * the text of a build error for a file that exists but is not valid; it names the path.
   */
  startBuild(
    workingDirectory: string,
  ): Promise<{ versionLock: PackageVersionLock; error?: string }>;
  /** Reports whether the last `startBuild` gave an error; the build then fails, and nothing needs to be requested for it. */
  failedAtBuildStart(): boolean;
  /**
   * Adds the answers that the build recorded to the lockfile, and returns the text of a build
   * error when the file cannot be written. Writes nothing when the build added no answer, when
   * the lockfile is frozen, and when the build failed after a CDN gave no version for a tag or
   * range.
   */
  endBuild(versionLock: PackageVersionLock, buildHasErrors: boolean): Promise<string | undefined>;
}

/** The entries of a lockfile by `name@requested`, or the reason why its text is not a valid lockfile. */
type ParsedPackageVersionLockfile =
  | { valid: true; entries: Map<string, string> }
  | { valid: false; reason: string };

function parsePackageVersionLockfile(text: string): ParsedPackageVersionLockfile {
  let lockfile: unknown;
  try {
    // An editor on Windows may write a byte order mark at the start of the file.
    lockfile = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch (error) {
    return { valid: false, reason: String(error) };
  }
  if (typeof lockfile !== "object" || lockfile === null || Array.isArray(lockfile)) {
    return { valid: false, reason: "The file does not hold a JSON object." };
  }
  const { lockfileVersion, packages } = lockfile as Record<string, unknown>;
  if (lockfileVersion !== PACKAGE_VERSION_LOCKFILE_VERSION) {
    return {
      valid: false,
      reason: `"lockfileVersion" is ${JSON.stringify(lockfileVersion)}, and this version of the plugin reads only ${PACKAGE_VERSION_LOCKFILE_VERSION}.`,
    };
  }
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) {
    return { valid: false, reason: '"packages" is not an object.' };
  }
  const entries = new Map<string, string>();
  for (const [key, version] of Object.entries(packages)) {
    if (CONTROL_CHARACTER.test(key)) {
      return {
        valid: false,
        reason: `The key ${JSON.stringify(key)} in "packages" contains a control character. Delete the entry.`,
      };
    }
    if (!PACKAGE_VERSION_LOCKFILE_KEY.test(key)) {
      return {
        valid: false,
        reason: `The key ${JSON.stringify(key)} in "packages" is not a package name with a tag or range, such as "react@^19.1.0".`,
      };
    }
    if (typeof version !== "string" || !isExactNpmVersion(version)) {
      return {
        valid: false,
        reason: `The entry ${JSON.stringify(key)} in "packages" has the value ${JSON.stringify(version)}, which is not an exact version such as "19.1.0".`,
      };
    }
    entries.set(key, version);
  }
  return { valid: true, entries };
}

/** Reads the text of the lockfile; `undefined` means that the file does not exist. Any other read failure rejects. */
async function readPackageVersionLockfileText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Writes the text of a lockfile: the format version, then the entries with their keys sorted by code unit, so that two builds write the same bytes. */
function writePackageVersionLockfileText(entries: ReadonlyMap<string, string>): string {
  const packages = Object.fromEntries(
    [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return `${JSON.stringify({ lockfileVersion: PACKAGE_VERSION_LOCKFILE_VERSION, packages }, null, 2)}\n`;
}

/**
 * Adds entries to the lockfile at `path`. It reads the file again, because another build may
 * have written it since this build started: an entry on disk that this build did not record
 * stays, and no entry is removed. It writes a temporary file in the same directory and renames
 * it, so that a reader never sees half a file. Returns the reason when the file on disk is not
 * a valid lockfile any more; a file system failure rejects.
 */
async function addEntriesToPackageVersionLockfile(
  path: string,
  addedVersions: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const textOnDisk = await readPackageVersionLockfileText(path);
    const onDisk: ParsedPackageVersionLockfile =
      textOnDisk === undefined
        ? { valid: true, entries: new Map() }
        : parsePackageVersionLockfile(textOnDisk);
    if (!onDisk.valid) return onDisk.reason;

    const { entries } = onDisk;
    let changed = false;
    for (const [key, version] of addedVersions) {
      // Never written: the next build could not read the file.
      if (!isPackageVersionLockfileKey(key)) continue;
      if (entries.get(key) === version) continue;
      entries.set(key, version);
      changed = true;
    }
    // Another build has already written the same answers.
    if (!changed) return undefined;

    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporaryPath, writePackageVersionLockfileText(entries));
      // Another process may have written the lockfile since it was read. Merge again then, so
      // that its entries are not lost. The last attempt writes in any case.
      const unchanged = (await readPackageVersionLockfileText(path)) === textOnDisk;
      if (!unchanged && attempt < LOCKFILE_WRITE_ATTEMPTS) continue;
      await rename(temporaryPath, path);
      return undefined;
    } finally {
      // After the rename this file is gone, and `force` ignores that.
      await rm(temporaryPath, { force: true });
    }
  }
}

// By lockfile path: the last write that a build of this process started. Two builds that share
// a lockfile write one after the other, so that the second one merges what the first one wrote.
const packageVersionLockfileWrites = new Map<string, Promise<unknown>>();

function writePackageVersionLockfileInTurn(
  path: string,
  write: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const turn = (packageVersionLockfileWrites.get(path) ?? Promise.resolve()).then(write);
  // A failure belongs to the build that caused it; the next write starts anew.
  const settled = turn.catch(() => undefined);
  packageVersionLockfileWrites.set(path, settled);
  void settled.then(() => {
    if (packageVersionLockfileWrites.get(path) === settled) {
      packageVersionLockfileWrites.delete(path);
    }
  });
  return turn;
}

/** Creates the lockfile reader and writer for the `lockfile` option; with `undefined` settings it reads and writes nothing. */
export function createPackageVersionLockfile(
  settings: PackageVersionLockfileSettings | undefined,
): PackageVersionLockfile {
  // Set by `startBuild` for a lockfile that the build can use.
  let lockfilePath: string | undefined;
  let startFailed = false;

  return {
    async startBuild(workingDirectory) {
      lockfilePath = undefined;
      startFailed = false;
      if (!settings) return { versionLock: createPackageVersionLock() };

      const path = resolve(workingDirectory, settings.path);
      let text: string | undefined;
      let parsed: ParsedPackageVersionLockfile;
      try {
        text = await readPackageVersionLockfileText(path);
        parsed =
          text === undefined
            ? { valid: true, entries: new Map() }
            : parsePackageVersionLockfile(text);
      } catch (error) {
        parsed = { valid: false, reason: String(error) };
      }
      if (!parsed.valid) {
        startFailed = true;
        return {
          versionLock: createPackageVersionLock(),
          error: `Cannot read the lockfile that the "lockfile" option names: ${path}. ${parsed.reason}`,
        };
      }

      lockfilePath = path;
      const frozenLockfile = settings.frozen ? { path, exists: text !== undefined } : undefined;
      return { versionLock: createPackageVersionLock(parsed.entries, frozenLockfile) };
    },
    failedAtBuildStart: () => startFailed,
    async endBuild(versionLock, buildHasErrors) {
      const path = lockfilePath;
      if (path === undefined || settings?.frozen) return undefined;
      const { addedVersions } = versionLock;
      // A build that adds nothing leaves the file alone, so a watch build does not touch it on each rebuild.
      if (addedVersions.size === 0) return undefined;
      if (buildHasErrors && versionLock.hasFailedVersionLookup) return undefined;

      try {
        const invalid = await writePackageVersionLockfileInTurn(path, () =>
          addEntriesToPackageVersionLockfile(path, addedVersions),
        );
        if (invalid === undefined) return undefined;
        return `Cannot update the lockfile that the "lockfile" option names: ${path}. The file changed during the build and is not valid any more. ${invalid}`;
      } catch (error) {
        return `Cannot write the lockfile that the "lockfile" option names: ${path}. ${String(error)}`;
      }
    },
  };
}
