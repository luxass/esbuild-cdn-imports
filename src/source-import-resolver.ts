import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { cdnProviders } from "./cdn-provider-registry";
import { isExternalImport, isRuntimeSchemeImport } from "./import-specifier";
import { resolveNpmPackage } from "./npm-package-resolver";
import { describeUserFileImporter } from "./package-importer";
import { isBrowserBuild } from "./published-package-resolver";

/** Resolves an import written in the user's own files; `null` leaves the import to esbuild. */
export async function resolveSourceImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null | undefined> {
  const { resolvedOptions, build, externals, debugLog } = context;

  if (args.kind === "entry-point") {
    return null;
  }

  if (args.path.startsWith(".")) {
    if (resolvedOptions.relativeImportsHandler) {
      return resolvedOptions.relativeImportsHandler(args, build);
    }
    return null;
  }

  // A provider may accept a path copied from its own pages, as jsDelivr does for /npm/….
  const providerPath = cdnProviders[resolvedOptions.cdn].resolveSourcePath?.(args.path);
  if (providerPath !== undefined) {
    debugLog("Resolved provider path:", { original: args.path, resolved: providerPath });
    return { path: providerPath, namespace: "cdn-imports" };
  }

  // cdn-resolve v3 only parses npm names; runtime schemes can still be external.
  if (isRuntimeSchemeImport(args.path) && isExternalImport(args.path, externals)) {
    return { external: true, path: args.path };
  }

  try {
    const parsed = parsePackage(args.path);

    if (resolvedOptions.exclude.includes(parsed.name)) {
      return null;
    }

    // A browser has no builtins. Pinning "events" or "buffer" says that the import means the
    // npm package of that name.
    const pinnedBrowserPackage =
      isBrowserBuild(build) &&
      resolvedOptions.versions[parsed.name] !== undefined &&
      !args.path.startsWith("node:") &&
      !isExternalImport(args.path, build.initialOptions.external ?? []);
    if (!pinnedBrowserPackage && isExternalImport(args.path, externals)) {
      return {
        external: true,
        path: args.path,
      };
    }

    if (resolvedOptions.versions[parsed.name]) {
      parsed.version = resolvedOptions.versions[parsed.name]!;
    }

    return resolveNpmPackage(context, parsed, args.kind, describeUserFileImporter(build, args));
  } catch (e) {
    debugLog("Error parsing package:", e);
    return null;
  }
}
