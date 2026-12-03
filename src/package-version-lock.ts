import type { CdnName } from "./plugin-options";

/**
 * The exact version that each CDN gave for `name@requested`, where `requested` is a tag or a
 * range. This is the seam for a lockfile: today the answers live in memory for one build.
 */
export type PackageVersionLock = Map<string, string>;

function packageVersionLockKey(cdn: CdnName, packageName: string, requested: string): string {
  return `${cdn} ${packageName}@${requested}`;
}

/** Looks up the exact version of a tag or range before the plugin asks the CDN; `undefined` means that the CDN must answer. */
export function lookUpLockedPackageVersion(
  lock: PackageVersionLock,
  cdn: CdnName,
  packageName: string,
  requested: string,
): string | undefined {
  return lock.get(packageVersionLockKey(cdn, packageName, requested));
}

/** Records the exact version that a CDN gave for a tag or range, so that the same request gets the same answer. */
export function recordLockedPackageVersion(
  lock: PackageVersionLock,
  cdn: CdnName,
  packageName: string,
  requested: string,
  exactVersion: string,
): void {
  lock.set(packageVersionLockKey(cdn, packageName, requested), exactVersion);
}
