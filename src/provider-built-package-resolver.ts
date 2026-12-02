import type { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { isCommonJsImport } from "./package-entries";
import { isExactNpmVersion } from "./package-versions";
import type { ResolvedCdnImportsOptions } from "./plugin-options";
import { isPublishedAssetPath } from "./published-file-probe";

/** Reports whether the configured provider builds this import itself, and so chooses the entry file. */
export function providerSelectsPackageEntry(
  resolvedOptions: ResolvedCdnImportsOptions,
  kind: OnResolveArgs["kind"],
  subpath: string | undefined,
): boolean {
  if (resolvedOptions.cdn === "esm") return true;
  if (resolvedOptions.cdn !== "jsdelivr" || !resolvedOptions.useJsdelivrEsm) return false;
  // jsDelivr only builds ES modules. A require(), a stylesheet import, and an asset such as
  // "pkg/style.css" load the published file.
  if (isCommonJsImport(kind) || kind === "import-rule" || kind === "url-token") return false;
  return !isPublishedAssetPath(subpath ?? "");
}

/** Uses the provider's own package URL as the module ID, because provider builds import each other by it. */
export async function resolveProviderBuiltPackage(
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
      warnings: isExactNpmVersion(version)
        ? undefined
        : [
            {
              text: `Could not read the exact version of ${parsed.name}@${version} from jsDelivr. If another module imports ${parsed.name} by its exact version, the bundle will contain two copies. Pin it with the "versions" option.`,
            },
          ],
    };
  }

  // esm.sh answers a package URL with re-exports of versioned build paths, which are already exact.
  return {
    path: buildCdnPackageUrl(resolvedOptions.cdn, `${parsed.name}@${parsed.version}${subpath}`),
    namespace: "cdn-imports",
  };
}
