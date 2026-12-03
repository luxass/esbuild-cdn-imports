import type { BuildOptions, OnResolveArgs } from "esbuild";
import type { Exports } from "resolve.exports";
import { exports as resolveExports } from "resolve.exports";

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

/** An exports map did not permit the requested entry for this build. */
export class PackageExportError extends Error {}

/** Reports whether esbuild is resolving a source CommonJS require. */
export function isCommonJsImport(kind: OnResolveArgs["kind"]): boolean {
  return kind === "require-call" || kind === "require-resolve";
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
  if (Object.hasOwn(manifest, "exports")) {
    const entry = subpath ? `.${subpath}` : ".";
    try {
      if (manifest.exports == null) throw new Error("The exports map does not expose any entry");
      const target = resolveExports(manifest, entry, {
        unsafe: true,
        conditions: [
          commonJs ? "require" : "import",
          ...(platform === "neutral" ? [] : [platform]),
          ...(options.conditions ?? (platform === "neutral" ? [] : ["module"])),
        ],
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

/** Reads a raw parent package's declared dependency range without guessing a version. */
export function getDeclaredDependency(
  manifest: CdnPackageManifest,
  name: string,
): string | undefined {
  if (manifest.name === name) return manifest.version;
  return (
    manifest.optionalDependencies?.[name] ??
    manifest.dependencies?.[name] ??
    manifest.peerDependencies?.[name]
  );
}
