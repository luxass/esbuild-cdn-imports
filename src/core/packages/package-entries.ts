import type { BuildOptions, OnResolveArgs } from "esbuild";
import type { Exports } from "resolve.exports";
import { exports as resolveExports, imports as resolveImports } from "resolve.exports";

import { shortenUrlForMessage, CdnImportsError, CdnRequestError } from "../context/plugin-messages";
import type { RequestLimits } from "../network/request-limits";
import { describeLimitReached } from "../network/request-limits";
import { isExactNpmVersion } from "../versions/package-versions";

export interface CdnPackageManifest {
  [field: string]: unknown;
  name: string;
  version?: string;
  exports?: Exports | null;
  main?: string;
  module?: string;
  browser?: string | Record<string, string | false>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** Reads the `version` of a manifest when it names one published version; a CDN may answer a tag or range with any JSON. */
export function readExactManifestVersion(manifest: CdnPackageManifest): string | undefined {
  const version: unknown = manifest.version;
  return typeof version === "string" && isExactNpmVersion(version) ? version : undefined;
}

/** An `exports` or `imports` map did not permit the requested entry for this build. */
export class PackageExportError extends Error {}

/** Reports whether esbuild is resolving a `require()` or `require.resolve()` call. */
export function isCommonJsImport(kind: OnResolveArgs["kind"]): boolean {
  return kind === "require-call" || kind === "require-resolve";
}

/** Tests for an `import`, `import()`, or `require()` in JavaScript, as opposed to an `@import` or `url()` in a stylesheet or an entry point. */
export function isScriptImport(kind: OnResolveArgs["kind"]): boolean {
  return kind === "import-statement" || kind === "dynamic-import" || isCommonJsImport(kind);
}

type PackageConditionOptions = Pick<BuildOptions, "platform" | "conditions">;

function readPackageConditions(
  kind: OnResolveArgs["kind"],
  options: PackageConditionOptions,
): string[] {
  const platform = options.platform ?? "browser";
  return [
    isCommonJsImport(kind) ? "require" : "import",
    ...(platform === "neutral" ? [] : [platform]),
    ...(options.conditions ?? (platform === "neutral" ? [] : ["module"])),
  ];
}

/** Resolves a `#name` import to a package file (`./lib/x.js`) or to another package's bare specifier. */
export function selectPackageImport(
  manifest: CdnPackageManifest,
  specifier: string,
  kind: OnResolveArgs["kind"],
  options: PackageConditionOptions,
): string {
  try {
    const target = resolveImports(manifest, specifier, {
      unsafe: true,
      conditions: readPackageConditions(kind, options),
    })?.[0];
    if (target) return target;
    throw new Error("No matching import condition");
  } catch (error) {
    throw new PackageExportError(
      `Cannot resolve ${specifier} in ${manifest.name}: ${String(error)}`,
      { cause: error },
    );
  }
}

/** Selects an entry using npm exports or the published package's legacy entry fields. */
export function selectPackageEntry(
  manifest: CdnPackageManifest,
  subpath: string | undefined,
  kind: OnResolveArgs["kind"],
  options: Pick<BuildOptions, "platform" | "conditions" | "mainFields">,
): string {
  const platform = options.platform ?? "browser";
  const commonJs = isCommonJsImport(kind);
  // Node ignores "exports": null and uses the legacy fields.
  if (manifest.exports != null) {
    const entry = subpath ? `.${subpath}` : ".";
    try {
      const target = resolveExports(manifest, entry, {
        unsafe: true,
        conditions: readPackageConditions(kind, options),
      })?.[0];
      if (target?.startsWith("./")) return target.slice(1);
      throw new Error("No matching export condition");
    } catch (error) {
      throw new PackageExportError(
        `Cannot resolve ${manifest.name}${subpath ?? ""}: ${String(error)}`,
        { cause: error },
      );
    }
  }
  if (subpath) return subpath;

  // Off the browser, esbuild reads "main" first for import as well, so that an import and a
  // require() of one package load the same file.
  const fields =
    options.mainFields ??
    (platform === "browser"
      ? commonJs
        ? ["browser", "main", "module"]
        : ["browser", "module", "main"]
      : ["main", "module"]);
  for (const field of fields) {
    const candidate = manifest[field];
    if (typeof candidate === "string" && candidate.length > 0) {
      return `/${candidate.replace(/^\.?\/+/, "")}`;
    }
  }
  return "";
}

// Matches a file path against one pattern of a `sideEffects` list. Two stars match any text,
// two stars and a slash any number of directories, one star any text without a slash, and "?"
// one character that is no slash.
//
// The pattern and the path are both text of the package, so the match must take a time that
// grows with the length of the two and no faster. A regular expression with one ".*" for each
// star takes a time that grows with a power of the length. This match keeps, for each part of
// the pattern, the set of positions in the path that the parts so far can end at.
function matchesSideEffectsPattern(pattern: string, packageFile: string): boolean {
  // As in esbuild and webpack: a pattern with no slash matches a file in any directory.
  const path = pattern.replace(/^\.\//u, "");
  const glob = path.includes("/") ? path : `**/${path}`;
  const end = packageFile.length;
  // reachable[position] says that the parts of the pattern so far match the path up to it.
  let reachable = new Uint8Array(end + 1);
  reachable[0] = 1;
  for (const part of glob.split(/(\*\*\/|\*\*|\*|\?)/u)) {
    if (part === "") continue;
    const next = new Uint8Array(end + 1);
    let any = false;
    for (let position = 0; position <= end; position += 1) {
      const atSlash = packageFile[position - 1] === "/";
      if (part === "**") {
        any ||= reachable[position] === 1;
        if (any) next[position] = 1;
      } else if (part === "**/") {
        // No directory at all, or any text that ends with a slash.
        if (reachable[position] === 1 || (any && atSlash)) next[position] = 1;
        any ||= reachable[position] === 1;
      } else if (part === "*") {
        const extended = position > 0 && next[position - 1] === 1 && !atSlash;
        if (reachable[position] === 1 || extended) next[position] = 1;
      } else if (part === "?") {
        if (position > 0 && reachable[position - 1] === 1 && !atSlash) next[position] = 1;
      } else if (reachable[position] === 1 && packageFile.startsWith(part, position)) {
        next[position + part.length] = 1;
      }
    }
    reachable = next;
  }
  return reachable[end] === 1;
}

/**
 * Reads the `sideEffects` field of a package for one of its files, such as `lib/index.js`:
 * `true` when the field says that the file has no side effects. The field is `false` for the
 * whole package, or a list of the files that do have side effects. A pattern in the list can
 * have `*`, `**`, and `?`. Any other value says nothing.
 */
export function declaresNoSideEffects(manifest: CdnPackageManifest, packageFile: string): boolean {
  const sideEffects: unknown = manifest.sideEffects;
  if (sideEffects === false) return true;
  if (!Array.isArray(sideEffects)) return false;
  return !sideEffects.some(
    (pattern) => typeof pattern === "string" && matchesSideEffectsPattern(pattern, packageFile),
  );
}

function readOwnRange(ranges: Record<string, string> | undefined, name: string) {
  if (!ranges || !Object.hasOwn(ranges, name)) return undefined;
  const range: unknown = ranges[name];
  return typeof range === "string" ? range : undefined;
}

/** The range a package declares for a dependency, and whether the app must provide that package. */
export interface DeclaredDependency {
  range: string;
  /** A peer dependency exists once, in the version the app chose. */
  peer: boolean;
}

/** Reads what a package declares for a dependency; its own name gives its own version. */
export function getDeclaredDependency(
  manifest: CdnPackageManifest,
  name: string,
): DeclaredDependency | undefined {
  if (manifest.name === name) {
    return manifest.version === undefined ? undefined : { range: manifest.version, peer: false };
  }
  const range =
    readOwnRange(manifest.optionalDependencies, name) ?? readOwnRange(manifest.dependencies, name);
  if (range !== undefined) return { range, peer: false };
  const peerRange = readOwnRange(manifest.peerDependencies, name);
  return peerRange === undefined ? undefined : { range: peerRange, peer: true };
}

/** The package that a file path belongs to: its name for the error text, and its root URL, which ends in `/`. */
export interface PackageFileOwner {
  name: string;
  packageRootUrl: string;
}

/**
 * Joins a file path with the root URL of its package. The path is text from a `package.json`:
 * an `exports` or `imports` target, `main`, `module`, `browser`, or the entry of a nested
 * `package.json`. Throws a `CdnImportsError` when the result is not a URL below the root:
 * `../` leaves the package, and `//host/`, the same with backslashes, or a full URL leaves
 * the CDN. Node rejects such a target in `exports` and `imports` too. Throws a `CdnRequestError` for a path above
 * `limits.maxUrlLength`: a pattern in `exports` can make a path of a megabyte from a short
 * import, and the check here is in front of each step that would copy it.
 */
export function resolvePackageFileUrl(
  file: string,
  owner: PackageFileOwner,
  limits: RequestLimits,
  // The entry of a nested `package.json` starts at the directory of that file.
  base: string = owner.packageRootUrl,
): URL {
  const { name, packageRootUrl } = owner;
  if (packageRootUrl.length + file.length > limits.maxUrlLength) {
    throw new CdnRequestError(
      describeLimitReached(
        "maxUrlLength",
        limits,
        packageRootUrl + file,
        `the URL has ${packageRootUrl.length + file.length} characters`,
      ),
    );
  }
  const url = URL.canParse(file, base) ? new URL(file, base) : undefined;
  if (!url?.href.startsWith(packageRootUrl)) {
    throw new CdnImportsError(
      `Cannot resolve the file ${JSON.stringify(shortenUrlForMessage(file))} of ${name}: the package.json names a file outside the package. A file of this package is below ${packageRootUrl}.`,
    );
  }
  return url;
}

/** A `browser` field entry: a file of the declaring package, another module, or `false` for none. */
export type BrowserReplacement = { file: string } | { module: string } | false;

function readBrowserMap(manifest: CdnPackageManifest): Record<string, unknown> | undefined {
  const { browser } = manifest;
  return typeof browser === "object" && browser !== null ? browser : undefined;
}

function readBrowserReplacement(
  map: Record<string, unknown>,
  key: string,
): BrowserReplacement | undefined {
  if (!Object.hasOwn(map, key)) return undefined;
  const replacement = map[key];
  if (replacement === false) return false;
  if (typeof replacement !== "string") return undefined;
  // "./shim.js" is a file of the declaring package; "shim-package" names another module.
  return /^\.{0,2}\//u.test(replacement)
    ? { file: replacement.replace(/^\.?\/+/u, "") }
    : { module: replacement };
}

/** Finds the `browser` replacement for a package file such as `./lib/node`, with or without its extension. */
export function findBrowserFileReplacement(
  manifest: CdnPackageManifest,
  packageFile: string,
): BrowserReplacement | undefined {
  const map = readBrowserMap(manifest);
  if (!map) return undefined;
  const base = packageFile.replace(/\/$/u, "");
  const candidates = [
    packageFile,
    `${base}.js`,
    `${base}.json`,
    `${base}/index.js`,
    `${base}/index.json`,
  ];
  for (const candidate of candidates) {
    // Published maps write the same file as "./lib/node.js" or "lib/node.js".
    const replacement =
      readBrowserReplacement(map, candidate) ?? readBrowserReplacement(map, candidate.slice(2));
    if (replacement !== undefined) return replacement;
  }
  return undefined;
}

/** Finds the `browser` replacement for a bare import such as `util` inside the declaring package. */
export function findBrowserModuleReplacement(
  manifest: CdnPackageManifest,
  specifier: string,
): BrowserReplacement | undefined {
  const map = readBrowserMap(manifest);
  return map ? readBrowserReplacement(map, specifier) : undefined;
}
