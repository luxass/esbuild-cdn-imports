import { isAbsolute, relative } from "node:path";

import type { OnResolveArgs, PluginBuild } from "esbuild";

import type { CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import { isExactNpmVersion } from "./package-versions";
import type { CdnName } from "./plugin-options";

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

/** Describes a file of the user as the importer of a package, by its path relative to esbuild's working directory. */
export function describeUserFileImporter(build: PluginBuild, args: OnResolveArgs): PackageImporter {
  const { importer } = args;
  if (!isAbsolute(importer)) {
    // esbuild names source from `stdin` "<stdin>", or by its `sourcefile` option.
    return { origin: "user-file", label: importer || "the entry point" };
  }
  const workingDirectory = build.initialOptions.absWorkingDir ?? process.cwd();
  return {
    origin: "user-file",
    label: relative(workingDirectory, importer).replaceAll("\\", "/"),
  };
}

/** Describes a downloaded module as the importer of a package: `name@version` of its package, or else its URL. */
export function describeCdnModuleImporter(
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
