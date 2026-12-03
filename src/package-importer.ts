import { isAbsolute, relative } from "node:path";

import type { OnResolveArgs, PluginBuild } from "esbuild";

import type { CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";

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
  const named = findCdnProviderByUrl(url)?.readModulePackage(url);
  return { origin, label: named ? `${named.name}@${named.version}` : url.href };
}
