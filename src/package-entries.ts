import type { BuildOptions, OnResolveArgs } from "esbuild";
import type { Exports } from "resolve.exports";
import { exports as resolveExports, imports as resolveImports } from "resolve.exports";

import { isExactNpmVersion } from "./package-versions";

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
        {
          cause: error,
        },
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

function matchesSideEffectsPattern(pattern: string, packageFile: string): boolean {
  // As in esbuild and webpack: a pattern with no slash matches a file in any directory.
  const path = pattern.replace(/^\.\//u, "");
  const glob = path.includes("/") ? path : `**/${path}`;
  const source = glob
    .split(/(\*\*\/|\*\*|\*|\?)/u)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      if (part === "?") return "[^/]";
      return part.replace(/[\\^$.+()[\]{}|]/gu, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`, "u").test(packageFile);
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
