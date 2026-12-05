import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";
import semverReverseCompare from "semver/functions/rcompare.js";
import semverSatisfies from "semver/functions/satisfies.js";
import semverValid from "semver/functions/valid.js";
import semverValidRange from "semver/ranges/valid.js";

import type { CdnImportsContext } from "../context/cdn-imports-context";
import type { PackageResolveMessages } from "../context/plugin-messages";
import { rethrowCdnImportsError, rethrowCdnRequestError } from "../context/plugin-messages";
import type { CdnPackageManifest } from "../packages/package-entries";
import { getDeclaredDependency, readExactManifestVersion } from "../packages/package-entries";
import type { PackageImporter, PackageRequestOrigin } from "../packages/package-importer";
import { fetchPackageManifest } from "../packages/package-manifest";
import type { CdnProvider } from "../providers/cdn-provider";
import type { PackageVersionUse } from "./duplicate-package-report";
import { reportTwoVersionsOfSharedPackage } from "./duplicate-package-report";
import type { PackageVersionLock } from "./package-version-lockfile";
import {
  createPackageVersionLock,
  lookUpLockedPackageVersion,
  recordLockedPackageVersion,
} from "./package-version-lockfile";
import { isExactNpmVersion, readResolvableDependencyRequest } from "./package-versions";

/** The versions that one build has resolved; cleared when a build starts, like the manifest cache. */
export interface BuildPackageVersions {
  /** By package name: each exact version in the build with its first request, in the order they were resolved. */
  resolvedVersions: Map<string, Map<string, PackageVersionUse>>;
  /** The exact version of each tag and range: the entries of the lockfile, then the answers of this build; see `PackageVersionLock`. */
  versionLock: PackageVersionLock;
  /** By package name: the version request that the next request for that package waits for. */
  pendingRequests: Map<string, Promise<unknown>>;
}

/** Creates the version state of one build: no resolved versions yet, and the version table that the lockfile gave, or an empty one. */
export function createBuildPackageVersions(
  versionLock: PackageVersionLock = createPackageVersionLock(),
): BuildPackageVersions {
  return { resolvedVersions: new Map(), versionLock, pendingRequests: new Map() };
}

/** One request for a package, after the pin rules chose what it asks for. */
export interface PackageVersionRequest {
  name: string;
  /** An exact version, a range, or a tag. */
  requested: string;
  importer: PackageImporter;
}

/**
 * Why a tag or range kept its name: the CDN gave no `package.json`, or one without an exact
 * `version`, or the lockfile is frozen and has no entry for it, so that no CDN was asked.
 */
export type UnresolvedPackageVersion =
  | "manifest-unreadable"
  | "manifest-without-version"
  | "frozen-lockfile-entry-missing";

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
  // An entry of the lockfile, or the answer that this build already has for the same request.
  const locked = lookUpLockedPackageVersion(versionLock, packageName, requested);
  if (locked !== undefined) {
    context.debugLog("Version from the version lock:", {
      requested: `${packageName}@${requested}`,
      version: locked,
    });
    return { version: locked };
  }
  // A frozen lockfile is complete by definition, so the CDN is not asked.
  if (versionLock.frozenLockfile) {
    return { version: requested, unresolved: "frozen-lockfile-entry-missing" };
  }

  let manifest: CdnPackageManifest;
  try {
    // jsDelivr answers a tag or range with the manifest; esm.sh and unpkg.com redirect to it.
    manifest = await fetchPackageManifest(
      context.cdnFetcher,
      provider.name,
      packageName,
      requested,
    );
  } catch (error) {
    // A `package.json` that is not a JSON object, and a request that the `network` or `limits`
    // option stopped, fail the import. A request that got no file keeps the tag or range.
    rethrowCdnImportsError(error);
    context.debugLog("Could not load package metadata:", error);
    versionLock.hasFailedVersionLookup = true;
    return { version: requested, unresolved: "manifest-unreadable" };
  }
  const version = readExactManifestVersion(manifest);
  if (version === undefined) {
    versionLock.hasFailedVersionLookup = true;
    return { version: requested, unresolved: "manifest-without-version" };
  }
  recordLockedPackageVersion(versionLock, packageName, requested, version);
  return { version };
}

/**
 * Finds the highest of `candidates` that the importing package of a CDN build accepts for
 * `packageName`. A build URL carries the exact version that the CDN chose and no range, so the
 * range comes from the `package.json` of the importing package: `optionalDependencies`,
 * `dependencies`, then `peerDependencies`. `undefined` means that no candidate is accepted, or
 * that nothing is known: the importing package is unknown, its `package.json` cannot be read,
 * or it declares no range for the package. This costs one `package.json` request per importing
 * package and build, so callers ask only when two major versions would enter the bundle.
 */
export async function findVersionInImporterDeclaredRange(
  context: CdnImportsContext,
  importer: Pick<PackageImporter, "cdnModulePackage">,
  packageName: string,
  candidates: Iterable<string>,
): Promise<string | undefined> {
  const importing = importer.cdnModulePackage;
  if (!importing) return undefined;
  let manifest: CdnPackageManifest;
  try {
    manifest = await fetchPackageManifest(
      context.cdnFetcher,
      importing.cdn,
      importing.name,
      importing.version,
    );
  } catch (error) {
    // This `package.json` is read for a range only, so one that cannot be used declares none.
    rethrowCdnRequestError(error);
    context.debugLog("Could not load the package metadata of an importing CDN build:", error);
    return undefined;
  }
  const declared = getDeclaredDependency(manifest, packageName);
  const request = declared && readResolvableDependencyRequest(packageName, declared.range);
  // An `npm:` alias range declares another package under this name.
  if (!request || request.name !== packageName) return undefined;
  const accepted = findReusablePackageVersion(candidates, request.version, "cdn-module");
  if (accepted !== undefined) {
    context.debugLog("Version from the declared range of an importing CDN build:", {
      importer: `${importing.name}@${importing.version}`,
      range: `${packageName}@${request.version}`,
      version: accepted,
    });
  }
  return accepted;
}

/**
 * Finds the exact version for a request without recording who asked: a version that the build
 * already has, then the request itself when it is exact, then the CDN's answer. A pin is read
 * with this, because a pin that does not apply puts no version into the build.
 *
 * An exact version in a CDN build URL beside a version of another major line in the build is
 * the one case that asks more: the importing package may declare a range that accepts the
 * version in the build, and then the bundle keeps one version.
 */
export async function findExactPackageVersion(
  context: CdnImportsContext,
  provider: CdnProvider,
  packageName: string,
  requested: string,
  importer: Pick<PackageImporter, "origin" | "cdnModulePackage">,
): Promise<PackageVersionResolution> {
  const resolved = [
    ...(context.buildPackageVersions.resolvedVersions.get(packageName)?.keys() ?? []),
  ];
  const reusable = findReusablePackageVersion(resolved, requested, importer.origin);
  if (reusable !== undefined) {
    // A range that shares a version gets an entry too. In another build the same range may be
    // the first request for the package, and esbuild decides that order. Without an entry it
    // would then get what the CDN answers at that time, and a frozen lockfile would fail.
    if (!isExactNpmVersion(requested)) {
      recordLockedPackageVersion(
        context.buildPackageVersions.versionLock,
        packageName,
        requested,
        reusable,
      );
    }
    return { version: reusable };
  }
  if (isExactNpmVersion(requested)) {
    if (importer.origin === "cdn-build-url" && resolved.length > 0) {
      const accepted = await findVersionInImporterDeclaredRange(
        context,
        importer,
        packageName,
        resolved,
      );
      if (accepted !== undefined) return { version: accepted };
    }
    // An exact version needs no request: the CDN could only repeat it.
    return { version: requested };
  }
  return askCdnForPackageVersion(context, provider, packageName, requested);
}

function recordResolvedPackageVersion(
  context: CdnImportsContext,
  request: PackageVersionRequest,
  version: string,
): PackageResolveMessages {
  const { resolvedVersions } = context.buildPackageVersions;
  const versions = resolvedVersions.get(request.name) ?? new Map<string, PackageVersionUse>();
  resolvedVersions.set(request.name, versions);
  if (versions.has(version)) return {};
  versions.set(version, { version, requested: request.requested, importer: request.importer });
  // Two versions of a package that is not shared are recorded, and reported if it becomes shared.
  return reportTwoVersionsOfSharedPackage(context, request.name);
}

/**
 * Records the exact version of a package whose file a CDN build names by path, such as
 * `/react@19.1.0/es2022/react.mjs` in esm.sh's build of `react-dom`. Such a path is used as
 * written and is no package request, but the version is in the bundle: a later request can
 * share it, and the build reports it when it is a second version of a shared package.
 */
export function recordPackageVersionOfBuildFile(
  context: CdnImportsContext,
  packageName: string,
  version: string,
  importer: PackageImporter,
): PackageResolveMessages {
  return recordResolvedPackageVersion(
    context,
    { name: packageName, requested: version, importer },
    version,
  );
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
    const found = await findExactPackageVersion(context, provider, name, requested, importer);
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
