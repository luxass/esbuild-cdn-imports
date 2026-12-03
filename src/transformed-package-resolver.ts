import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { isCommonJsImport } from "./package-entries";
import type { ResolvedCdnImportsOptions } from "./plugin-options";

/** Reports whether the configured provider builds this import itself, and so chooses the entry file. */
export function providerSelectsPackageEntry(
  resolvedOptions: ResolvedCdnImportsOptions,
  kind: OnResolveArgs["kind"],
): boolean {
  if (resolvedOptions.cdn === "esm") return true;
  // jsDelivr only builds ES modules; a require() loads the published CommonJS file.
  return (
    resolvedOptions.cdn === "jsdelivr" && resolvedOptions.useJsdelivrEsm && !isCommonJsImport(kind)
  );
}

/**
 * Uses the provider's own package URL as the esbuild module ID.
 * A provider's build imports its dependencies through these URLs, so an app import
 * and a library's import of the same package must name the same URL to share one module.
 */
export async function resolveTransformedPackage(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
): Promise<OnResolveResult> {
  const { resolvedOptions, packageManifestStore } = context;
  const subpath = parsed.path ?? "";

  if (resolvedOptions.cdn === "jsdelivr") {
    // jsDelivr builds import exact versions (/npm/preact@10.26.9/+esm), so pin a tag or range first.
    const version = await packageManifestStore.resolveExactVersion(parsed.name, parsed.version);
    return {
      path: buildCdnPackageUrl("jsdelivr", `${parsed.name}@${version}${subpath}/+esm`),
      namespace: "cdn-imports",
    };
  }

  // esm.sh answers a package URL with re-exports of versioned build paths, which are already exact.
  return {
    path: buildCdnPackageUrl(resolvedOptions.cdn, `${parsed.name}@${parsed.version}${subpath}`),
    namespace: "cdn-imports",
  };
}
