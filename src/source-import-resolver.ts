import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { buildCdnPackageUrl, stripJsdelivrNpmPrefix } from "./cdn-package-url";
import { isExternalImport, isRuntimeSchemeImport } from "./import-specifier";
import { resolveNpmPackage } from "./npm-package-resolver";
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

  // handle paths that start with /npm/ for jsdelivr
  if (args.path.startsWith("/npm/") && resolvedOptions.cdn === "jsdelivr") {
    const normalizedPath = stripJsdelivrNpmPrefix(args.path);
    debugLog("Normalized /npm/ path:", { original: args.path, normalized: normalizedPath });

    return {
      path: buildCdnPackageUrl(resolvedOptions.cdn, normalizedPath),
      namespace: "cdn-imports",
    };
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

    return resolveNpmPackage(context, parsed, args.kind);
  } catch (e) {
    debugLog("Error parsing package:", e);
    return null;
  }
}
