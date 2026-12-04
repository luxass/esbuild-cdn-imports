/**
 * The exact version of each tag or range that a build has an answer for. A build starts with the
 * entries of the lockfile, when the `lockfile` option is set, and adds its own answers. Without
 * a lockfile the table starts empty and lives in memory for one build.
 *
 * A key names no CDN, because the version that npm gives a tag or range does not depend on the CDN.
 */
export interface PackageVersionLock {
  /** By `name@requested`: the entries of the lockfile when the build started, then the answers that this build added. */
  lockedVersions: Map<string, string>;
  /** By `name@requested`: only the answers that this build added. The lockfile gets them when the build ends. */
  addedVersions: Map<string, string>;
  /**
   * Set when the `lockfile` option is frozen. A tag or range without an entry is then a build
   * error, and the plugin does not ask a CDN for its version.
   */
  frozenLockfile?: FrozenPackageVersionLockfile;
  /**
   * Whether a CDN gave no exact version for a tag or range in this build. A build that fails
   * after that writes no lockfile.
   */
  hasFailedVersionLookup: boolean;
}

/** The frozen lockfile, as the error for a missing entry names it. */
export interface FrozenPackageVersionLockfile {
  /** The absolute path of the lockfile. */
  path: string;
  /** Whether the file was there when the build started. A missing file is a lockfile with no entries. */
  exists: boolean;
}

/** Creates the version table of one build from lockfile entries, whose keys are `name@requested`; with no entries it starts empty. */
export function createPackageVersionLock(
  lockfileEntries: Iterable<[string, string]> = [],
  frozenLockfile?: FrozenPackageVersionLockfile,
): PackageVersionLock {
  return {
    lockedVersions: new Map(lockfileEntries),
    addedVersions: new Map(),
    frozenLockfile,
    hasFailedVersionLookup: false,
  };
}

/** Writes the key of a tag or range in the version table and in the lockfile, such as `react@^19.1.0`. */
export function packageVersionLockKey(packageName: string, requested: string): string {
  return `${packageName}@${requested}`;
}

/** Looks up the exact version of a tag or range before the plugin asks the CDN; `undefined` means that the CDN must answer. */
export function lookUpLockedPackageVersion(
  lock: PackageVersionLock,
  packageName: string,
  requested: string,
): string | undefined {
  return lock.lockedVersions.get(packageVersionLockKey(packageName, requested));
}

/**
 * Records the exact version that a tag or range got in this build, so that the same request gets
 * the same answer. An entry that the table already has stays as it is: a lockfile entry changes
 * only when the user deletes it.
 */
export function recordLockedPackageVersion(
  lock: PackageVersionLock,
  packageName: string,
  requested: string,
  exactVersion: string,
): void {
  const key = packageVersionLockKey(packageName, requested);
  if (lock.lockedVersions.has(key)) return;
  lock.lockedVersions.set(key, exactVersion);
  lock.addedVersions.set(key, exactVersion);
}

/** Writes the build error for a tag or range that a frozen lockfile has no entry for. */
export function describeMissingFrozenLockfileEntry(
  frozenLockfile: FrozenPackageVersionLockfile,
  packageName: string,
  requested: string,
): string {
  const file = frozenLockfile.exists
    ? frozenLockfile.path
    : `${frozenLockfile.path}, which does not exist`;
  return `Missing entry in the frozen lockfile: "${packageVersionLockKey(packageName, requested)}" is not in ${file}. With "frozen" the plugin does not ask a CDN for the version of a tag or range. To add the entry, run the build once without "frozen".`;
}
