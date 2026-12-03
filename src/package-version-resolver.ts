import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";
import semverReverseCompare from "semver/functions/rcompare.js";
import semverSatisfies from "semver/functions/satisfies.js";
import semverValid from "semver/functions/valid.js";
import semverValidRange from "semver/ranges/valid.js";

import type { CdnImportsContext } from "./cdn-imports-context";
import type { CdnProvider } from "./cdn-provider";
import type { PackageVersionUse } from "./duplicate-package-report";
import { reportTwoVersionsOfSharedPackage } from "./duplicate-package-report";
import type { CdnPackageManifest } from "./package-entries";
import { readExactManifestVersion } from "./package-entries";
import type { PackageImporter, PackageRequestOrigin } from "./package-importer";
import type { PackageResolveMessages } from "./package-resolve-messages";
import type { PackageVersionLock } from "./package-version-lock";
import { lookUpLockedPackageVersion, recordLockedPackageVersion } from "./package-version-lock";
import { isExactNpmVersion } from "./package-versions";

/** The versions that one build has resolved; cleared when a build starts, like the manifest cache. */
export interface BuildPackageVersions {
  /** By package name: each exact version in the build with its first request, in the order they were resolved. */
  resolvedVersions: Map<string, Map<string, PackageVersionUse>>;
  /** What the CDNs answered for tags and ranges; see `PackageVersionLock`. */
  versionLock: PackageVersionLock;
  /** By package name: the version request that the next request for that package waits for. */
  pendingRequests: Map<string, Promise<unknown>>;
}

/** Creates the empty version state of one build. */
export function createBuildPackageVersions(): BuildPackageVersions {
  return { resolvedVersions: new Map(), versionLock: new Map(), pendingRequests: new Map() };
}

/** One request for a package, after the pin rules chose what it asks for. */
export interface PackageVersionRequest {
  name: string;
  /** An exact version, a range, or a tag. */
  requested: string;
  importer: PackageImporter;
}

/** Why a tag or range kept its name: the CDN gave no `package.json`, or one without an exact `version`. */
export type UnresolvedPackageVersion = "manifest-unreadable" | "manifest-without-version";

/** The version that a package request gets. */
export interface PackageVersionResolution {
  /** The exact version; the requested tag or range when `unresolved` is set. */
  version: string;
  unresolved?: UnresolvedPackageVersion;
}

function isOnSameReleaseLine(version: string, other: string): boolean {
  const major = semverMajor(version);
  if (major !== semverMajor(other)) return false;
  // Below 1.0.0 a minor release may break, as npm's caret ranges assume.
  return major > 0 || semverMinor(version) === semverMinor(other);
}

/**
 * Finds the highest version in the build that a request can share. A range shares a version
 * that satisfies it. An exact version that a CDN wrote into a build shares a version on its
 * major line (its minor line below 1.0.0): the CDN chose it when it made the build, and the
 * version that the app already has must win. A tag shares nothing here.
 */
export function findReusablePackageVersion(
  resolvedVersions: Iterable<string>,
  requested: string,
  origin: PackageRequestOrigin,
): string | undefined {
  let canShare: (version: string) => boolean;
  if (isExactNpmVersion(requested)) {
    if (origin !== "cdn-build-url" || semverValid(requested) === null) return undefined;
    canShare = (version) => isOnSameReleaseLine(version, requested);
  } else if (semverValidRange(requested) !== null) {
    // A prerelease that the app chose, such as a canary of React, satisfies a library's ">=18".
    canShare = (version) => semverSatisfies(version, requested, { includePrerelease: true });
  } else {
    return undefined;
  }
  return [...resolvedVersions]
    .filter((version) => semverValid(version) !== null && canShare(version))
    .sort(semverReverseCompare)[0];
}

async function askCdnForPackageVersion(
  context: CdnImportsContext,
  provider: CdnProvider,
  packageName: string,
  requested: string,
): Promise<PackageVersionResolution> {
  const { versionLock } = context.buildPackageVersions;
  const locked = lookUpLockedPackageVersion(versionLock, provider.name, packageName, requested);
  if (locked !== undefined) return { version: locked };

  let manifest: CdnPackageManifest;
  try {
    // jsDelivr answers a tag or range with the manifest; esm.sh and unpkg.com redirect to it.
    manifest = await context.packageManifestStores[provider.name].get(packageName, requested);
  } catch (error) {
    context.debugLog("Could not load package metadata:", error);
    return { version: requested, unresolved: "manifest-unreadable" };
  }
  const version = readExactManifestVersion(manifest);
  if (version === undefined) return { version: requested, unresolved: "manifest-without-version" };
  recordLockedPackageVersion(versionLock, provider.name, packageName, requested, version);
  return { version };
}

/**
 * Finds the exact version for a request without recording who asked: the request itself when it
 * is exact and no CDN chose it, then a version that the build already has, then the CDN's answer.
 * A pin is read with this, because a pin that does not apply puts no version into the build.
 */
export async function findExactPackageVersion(
  context: CdnImportsContext,
  provider: CdnProvider,
  packageName: string,
  requested: string,
  origin: PackageRequestOrigin,
): Promise<PackageVersionResolution> {
  const resolved = context.buildPackageVersions.resolvedVersions.get(packageName);
  const reusable = findReusablePackageVersion(resolved?.keys() ?? [], requested, origin);
  if (reusable !== undefined) return { version: reusable };
  // An exact version needs no request: the CDN could only repeat it.
  if (isExactNpmVersion(requested)) return { version: requested };
  return askCdnForPackageVersion(context, provider, packageName, requested);
}

function recordResolvedPackageVersion(
  context: CdnImportsContext,
  request: PackageVersionRequest,
  version: string,
): PackageResolveMessages {
  const { resolvedVersions } = context.buildPackageVersions;
  let versions = resolvedVersions.get(request.name);
  if (!versions) {
    versions = new Map();
    resolvedVersions.set(request.name, versions);
  }
  if (versions.has(version)) return {};
  versions.set(version, { version, requested: request.requested, importer: request.importer });
  // Two versions of a package that is not shared are recorded, and reported if it becomes shared.
  return reportTwoVersionsOfSharedPackage(context, request.name);
}

/**
 * Gives a package request its exact version, so that no module ID holds a tag or a range, and
 * reports when the build gets a second version of a shared package. The rule: one package gets one
 * exact version in a build, unless two requests cannot share one.
 *
 * Requests for one package are answered in the order they arrive, so that a later request can
 * share the version of an earlier one that still waits for the CDN.
 */
export function resolvePackageVersion(
  context: CdnImportsContext,
  provider: CdnProvider,
  request: PackageVersionRequest,
): Promise<PackageVersionResolution & PackageResolveMessages> {
  const { name, requested, importer } = request;
  // An exact version that the user or a package wrote is known at once, so a request that
  // waits behind another one can already share it.
  if (isExactNpmVersion(requested) && importer.origin !== "cdn-build-url") {
    const messages = recordResolvedPackageVersion(context, request, requested);
    return Promise.resolve({ version: requested, ...messages });
  }

  const { pendingRequests } = context.buildPackageVersions;
  const resolution = (pendingRequests.get(name) ?? Promise.resolve()).then(async () => {
    const found = await findExactPackageVersion(
      context,
      provider,
      name,
      requested,
      importer.origin,
    );
    if (found.unresolved) return found;
    return { ...found, ...recordResolvedPackageVersion(context, request, found.version) };
  });
  // A failure belongs to the request that caused it; the next one starts anew.
  pendingRequests.set(
    name,
    resolution.catch(() => undefined),
  );
  return resolution;
}

/** Warns that a tag or range kept its name in a module ID, because the CDN's `package.json` gave no exact version for it. */
export function warnUnresolvedPackageVersion(
  context: CdnImportsContext,
  provider: CdnProvider,
  packageName: string,
  requested: string,
): PackageResolveMessages {
  return {
    warnings: context.warnOnce(
      `Could not read the exact version of ${packageName}@${requested} from ${provider.label}. If another module imports ${packageName} by its exact version, the bundle will contain two copies. Pin it with the "versions" option.`,
    ),
  };
}
