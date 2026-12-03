import { isAbsolute, relative } from "node:path";

import type { OnResolveArgs, PluginBuild } from "esbuild";

import type { CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { isExactNpmVersion } from "./package-versions";
import type { CdnName, PackageResolveRequest } from "./plugin-options";

/**
 * Where a package request is written: in a file of the user, as a bare import in a downloaded
 * module, or as a package URL in a CDN build. Only a CDN build URL carries a version that the
 * CDN chose, so only there an exact version gives way to the version that the build already has.
 */
export type PackageRequestOrigin = "user-file" | "cdn-module" | "cdn-build-url";

/** Who asks for a package: what the version rule and a duplicate report need to know about the importer. */
export interface PackageImporter {
  origin: PackageRequestOrigin;
  /** A file of the user relative to the working directory, or `name@version` of the importing package; a URL when neither is known. */
  label: string;
  /**
   * The package that the URL of the importing CDN module names, and the CDN that serves it. Set
   * when that URL names an exact version, so that the version rule can read what this exact
   * package declares for a package that its build names by URL.
   */
  cdnModulePackage?: { cdn: CdnName; name: string; version: string };
}

/** The importer of one package request at its entry point: what the plugin's own rules need, and what the `resolvePackage` hook is told. */
export interface PackageRequestImporter extends PackageImporter {
  /** The `importer` of the hook's request: the user's file as esbuild names it, or the URL of the CDN module with its package where that is known. */
  resolveRequestImporter: PackageResolveRequest["importer"];
}

/** Describes a file of the user as the importer of a package, by its path relative to esbuild's working directory; the hook gets the path as esbuild names it. */
export function describeUserFileImporter(
  build: PluginBuild,
  args: OnResolveArgs,
): PackageRequestImporter {
  const { importer } = args;
  const resolveRequestImporter = { type: "user-file", path: importer } as const;
  if (!isAbsolute(importer)) {
    // esbuild names source from `stdin` "<stdin>", or by its `sourcefile` option.
    return { origin: "user-file", label: importer || "the entry point", resolveRequestImporter };
  }
  const workingDirectory = build.initialOptions.absWorkingDir ?? process.cwd();
  return {
    origin: "user-file",
    label: relative(workingDirectory, importer).replaceAll("\\", "/"),
    resolveRequestImporter,
  };
}

function describeCdnModuleForReports(
  importer: Pick<CdnModuleData, "manifest" | "responseUrl"> | undefined,
  origin: Exclude<PackageRequestOrigin, "user-file">,
): PackageImporter {
  const manifest = importer?.manifest;
  if (manifest?.name) {
    const version = typeof manifest.version === "string" ? `@${manifest.version}` : "";
    return { origin, label: manifest.name + version };
  }
  if (!importer?.responseUrl) return { origin, label: "a CDN module" };
  const url = new URL(importer.responseUrl);
  const provider = findCdnProviderByUrl(url);
  const named = provider?.readModulePackage(url);
  if (!provider || !named) return { origin, label: url.href };
  const label = `${named.name}@${named.version}`;
  // A URL that the user wrote can name a tag or a range, which names no one `package.json`.
  if (!isExactNpmVersion(named.version)) return { origin, label };
  return { origin, label, cdnModulePackage: { cdn: provider.name, ...named } };
}

/** Reads the package of a CDN module for the `resolvePackage` hook: from the `package.json` of published files, or else from the module's URL on a known CDN. */
function readCdnModulePackageForHook(
  manifest: CdnModuleData["manifest"],
  moduleUrl: string,
): { name: string; version: string } | undefined {
  if (manifest?.name && typeof manifest.version === "string") {
    return { name: manifest.name, version: manifest.version };
  }
  if (!URL.canParse(moduleUrl)) return undefined;
  const url = new URL(moduleUrl);
  const named = findCdnProviderByUrl(url)?.readModulePackage(url);
  return named && { name: named.name, version: named.version };
}

/**
 * Describes a downloaded module as the importer of a package: `name@version` of its package, or
 * else its URL. `moduleUrl` is the URL that the `resolvePackage` hook is told. It is given apart
 * from `importer`, because a file that a `browser` map replaces is never loaded and so has no
 * response URL.
 */
export function describeCdnModuleImporter(
  importer: Pick<CdnModuleData, "manifest" | "responseUrl"> | undefined,
  origin: Exclude<PackageRequestOrigin, "user-file">,
  moduleUrl: string,
): PackageRequestImporter {
  const modulePackage = readCdnModulePackageForHook(importer?.manifest, moduleUrl);
  return {
    ...describeCdnModuleForReports(importer, origin),
    resolveRequestImporter: {
      type: "cdn-module",
      url: moduleUrl,
      ...(modulePackage ? { package: modulePackage } : {}),
    },
  };
}
