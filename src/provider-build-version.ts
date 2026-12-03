import type { parsePackage } from "cdn-resolve";
import type { OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { isExactNpmVersion } from "./package-versions";

/** The exact version for a provider build URL, and a warning when the manifest could not give one. */
export interface ProviderBuildVersion {
  version: string;
  warnings: OnResolveResult["warnings"];
}

/** Turns a tag or range into the exact version that a provider's builds name for their dependencies. */
export async function resolveProviderBuildVersion(
  context: CdnImportsContext,
  providerLabel: string,
  parsed: ReturnType<typeof parsePackage>,
): Promise<ProviderBuildVersion> {
  const version = await context.packageManifestStore.resolveExactVersion(
    parsed.name,
    parsed.version,
  );
  return {
    version,
    warnings: isExactNpmVersion(version)
      ? undefined
      : context.warnOnce(
          `Could not read the exact version of ${parsed.name}@${version} from ${providerLabel}. If another module imports ${parsed.name} by its exact version, the bundle will contain two copies. Pin it with the "versions" option.`,
        ),
  };
}
