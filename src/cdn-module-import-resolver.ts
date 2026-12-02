import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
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

  // Every bare package import takes the same path as an import in the user's files, so one
  // package and version always gets one module ID. A pin wins over a version in the specifier;
  // without either, a raw parent's declared dependency range applies.
  if (!args.path.startsWith(".")) {
    const parsed = parsePackage(args.path);
    const hasVersion = args.path !== parsed.name + (parsed.path ?? "");
    const declaredVersion =
      !hasVersion && parent?.manifest
        ? getDeclaredDependency(parent.manifest, parsed.name)
        : undefined;
    parsed.version = resolvedOptions.versions[parsed.name] || declaredVersion || parsed.version;
    return resolveNpmPackage(context, parsed, args.kind);
  }

  return null;
}
