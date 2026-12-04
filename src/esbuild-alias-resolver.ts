import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { isAliasedFilePath } from "./esbuild-alias-option";
import { resolveSourceImport } from "./source-import-resolver";

/**
 * Resolves the target of an alias for an import in a CDN module. esbuild resolves such a target
 * in the working directory and not beside the importer, so that the project selects the
 * version of the substitute. The plugin does the same: a package is requested like an import in
 * a file of the user, and a file path is left to esbuild.
 */
export async function resolveAliasedCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
  target: string,
): Promise<OnResolveResult | null | undefined> {
  const resolveDir = context.build.initialOptions.absWorkingDir ?? process.cwd();
  if (isAliasedFilePath(target)) {
    return context.build.resolve(target, { kind: args.kind, resolveDir });
  }
  const sourceImport = {
    ...args,
    path: target,
    namespace: "file",
    resolveDir,
    pluginData: undefined,
  };
  return resolveSourceImport(context, sourceImport, { aliasApplied: true });
}
