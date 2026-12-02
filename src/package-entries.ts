import type { BuildOptions, OnResolveArgs } from "esbuild";
import type { Exports } from "resolve.exports";
import { exports as resolveExports, imports as resolveImports } from "resolve.exports";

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

  const fields =
    options.mainFields ??
    (platform === "browser"
      ? commonJs
        ? ["browser", "main", "module"]
        : ["browser", "module", "main"]
      : commonJs
        ? ["main", "module"]
        : ["module", "main"]);
  for (const field of fields) {
    const candidate = manifest[field];
    if (typeof candidate === "string" && candidate.length > 0) {
      return `/${candidate.replace(/^\.?\/+/, "")}`;
    }
  }
  return "";
}

function readOwnRange(ranges: Record<string, string> | undefined, name: string) {
  if (!ranges || !Object.hasOwn(ranges, name)) return undefined;
  const range: unknown = ranges[name];
  return typeof range === "string" ? range : undefined;
}

/** Reads the range a package declares for a dependency, or its own version for its own name. */
export function getDeclaredDependency(
  manifest: CdnPackageManifest,
  name: string,
): string | undefined {
  if (manifest.name === name) return manifest.version;
  return (
    readOwnRange(manifest.optionalDependencies, name) ??
    readOwnRange(manifest.dependencies, name) ??
    readOwnRange(manifest.peerDependencies, name)
  );
}
