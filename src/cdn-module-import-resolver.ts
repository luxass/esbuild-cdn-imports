import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { buildCdnPackageUrl } from "./cdn-package-url";
import { CJS_EXTENSIONS, isExternalImport } from "./import-specifier";
import { isCdnUrlPath, probeCommonJsUrl, resolveCdnUrlPath } from "./module-url";
import { resolveNpmPackage } from "./npm-package-resolver";
import { getDeclaredDependency, isCommonJsImport } from "./package-entries";

/** Resolves an import found inside a downloaded module against that module's URL or package. */
export async function resolveCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null> {
  const { resolvedOptions, externals, debugLog } = context;

  debugLog("Intercepted import from CDN:", args);

  if (isExternalImport(args.path, externals)) {
    return {
      external: true,
      path: args.path,
    };
  }

  const parent = args.pluginData as CdnModuleData | undefined;
  const commonJs = isCommonJsImport(args.kind);
  if (isCdnUrlPath(args.path)) {
    const url = resolveCdnUrlPath(args.path, parent?.packageUrl ?? args.importer);
    return {
      path: commonJs ? await probeCommonJsUrl(url, CJS_EXTENSIONS) : url.href,
      namespace: "cdn-imports",
      pluginData: {
        raw: parent?.raw,
        manifest: args.path.startsWith("/") ? undefined : parent?.manifest,
      } satisfies CdnModuleData,
    };
  }

  // Only bare package imports go through npm metadata and provider transforms.
  if (!args.path.startsWith(".")) {
    const path = args.path;
    const parsed = parsePackage(path);
    if (parent?.manifest) {
      const dependencyVersion = getDeclaredDependency(parent.manifest, parsed.name);
      if (dependencyVersion && path === parsed.name + (parsed.path ?? "")) {
        parsed.version = resolvedOptions.versions[parsed.name] ?? dependencyVersion;
        return resolveNpmPackage(context, parsed, args.kind);
      }
    }

    if (resolvedOptions.cdnOptions) {
      parsed.version = resolvedOptions.versions[parsed.name] ?? parsed.version;
      return resolveNpmPackage(context, parsed, args.kind);
    }

    // check if this is a package with a subpath (e.g., @modelcontextprotocol/sdk/types.js)
    const isPackageWithSubpath = path.includes("/") && !path.startsWith("http");

    if (isPackageWithSubpath) {
      // for packages with subpaths, try to resolve them directly
      try {
        // first try with the path as is
        const url = buildCdnPackageUrl(resolvedOptions.cdn, path);
        const response = await fetch(url, { method: "HEAD" });
        if (response.ok) {
          debugLog("Package with subpath exists, using directly:", url);
          return {
            path: url,
            namespace: "cdn-imports",
            pluginData: {
              jsdelivrEsm:
                !commonJs && resolvedOptions.useJsdelivrEsm && resolvedOptions.cdn === "jsdelivr",
            },
          };
        }

        // if that fails, try parsing as a package
        const parsed = parsePackage(path);
        if (resolvedOptions.versions[parsed.name]) {
          parsed.version = resolvedOptions.versions[parsed.name]!;
        }

        // try with the parsed package
        const packageUrl = buildCdnPackageUrl(
          resolvedOptions.cdn,
          `${parsed.name}@${parsed.version}${parsed.path || ""}`,
        );

        const packageResponse = await fetch(packageUrl, { method: "HEAD" });

        if (packageResponse.ok) {
          debugLog("Package with subpath resolved, using:", packageUrl);

          return {
            path: packageUrl,
            namespace: "cdn-imports",
            pluginData: {
              jsdelivrEsm:
                !commonJs && resolvedOptions.useJsdelivrEsm && resolvedOptions.cdn === "jsdelivr",
            },
          };
        }
      } catch (e) {
        debugLog("Failed to resolve package with subpath:", e);
        // continue with regular resolution
      }
    } else {
      // for regular paths, try to fetch the url directly first
      try {
        const url = buildCdnPackageUrl(resolvedOptions.cdn, path);
        const response = await fetch(url, { method: "HEAD" });

        debugLog("Direct URL check:", { url, redirected: response.redirected });

        if (response.ok && !response.redirected) {
          debugLog("URL exists, using directly:", url);
          return {
            path: url,
            namespace: "cdn-imports",
            pluginData: {
              jsdelivrEsm:
                !commonJs && resolvedOptions.useJsdelivrEsm && resolvedOptions.cdn === "jsdelivr",
            },
          };
        }
      } catch (e) {
        debugLog("Failed to fetch URL directly:", e);
        // continue with regular resolution
      }
    }

    if (resolvedOptions.versions[parsed.name]) {
      parsed.version = resolvedOptions.versions[parsed.name]!;
    }
    return resolveNpmPackage(context, parsed, args.kind);
  }

  return null;
}
