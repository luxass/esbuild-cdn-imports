import semverMajor from "semver/functions/major.js";
import semverMinor from "semver/functions/minor.js";
import semverSatisfies from "semver/functions/satisfies.js";
import semverValid from "semver/functions/valid.js";
import semverIntersects from "semver/ranges/intersects.js";
import semverValidRange from "semver/ranges/valid.js";

const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const NPM_ALIAS_RANGE = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.+))?$/u;

/**
 * The request of a package URL in a CDN build that names no version, such as esm.sh's
 * `/react-dom?target=es2022`. The importing package declares no range for the package, so the
 * request accepts each version: a `versions` pin, then a version that the build already has,
 * then the newest version, which each CDN gives for this range.
 */
export const ANY_PACKAGE_VERSION = "*";

/** Tests for one published version, as opposed to a tag such as `latest` or a range such as `^1.2.0`. */
export function isExactNpmVersion(version: string): boolean {
  // The pattern accepts a leading zero and a number above 2^53. semver accepts neither, and its
  // functions throw for a version that it does not accept.
  return EXACT_NPM_VERSION.test(version) && semverValid(version) !== null;
}

/**
 * Turns a `package.json` dependency range into the package and version to request from a CDN,
 * or `undefined` when a CDN cannot resolve the range: a workspace, catalog, file, link, git, or
 * URL range, `*`, or an empty string. An `npm:` alias always names its package; a range behind
 * it that a CDN cannot resolve means `latest`.
 */
export function readResolvableDependencyRequest(
  name: string,
  range: string,
): { name: string; version: string } | undefined {
  const alias = NPM_ALIAS_RANGE.exec(range);
  if (alias?.[1]) return readDependencyRequest(alias[1], alias[2] ?? "latest");
  const version = range.trim();
  // Workspace, file, git, and URL ranges name sources that a CDN cannot serve.
  if (version === "" || version === "*" || /[:/]/u.test(version)) return undefined;
  return { name, version };
}

/** Turns a `package.json` dependency range into the package and version to request from a CDN; a range that a CDN cannot resolve means `latest`. */
export function readDependencyRequest(
  name: string,
  range: string,
): { name: string; version: string } {
  return readResolvableDependencyRequest(name, range) ?? { name, version: "latest" };
}

/**
 * Reports whether a `versions` pin can stand in for the version that an importer asks for.
 * It can when the request allows the pin's major line (its minor line below 1.0.0), as `^19.2.0`
 * allows a pin of 19.1.0. A request for another major version, as `^4.0.0` beside a pin of
 * 6.2.1, means that the importer needs different code.
 */
export function pinSatisfiesRequest(pin: string, requested: string): boolean {
  // A tag or range as a pin, or a tag as a request, gives nothing to compare.
  if (!isExactNpmVersion(pin)) return true;
  const major = semverMajor(pin);
  const pinLine = major > 0 ? `^${major}.0.0` : `~0.${semverMinor(pin)}.0`;
  if (isExactNpmVersion(requested)) {
    return semverSatisfies(requested, pinLine, { includePrerelease: true });
  }
  if (semverValidRange(requested) === null) return true;
  return semverIntersects(requested, pinLine, { includePrerelease: true });
}
