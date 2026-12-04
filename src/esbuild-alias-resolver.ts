import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";
import { isAliasedFilePath, readAliasedSubpath } from "./esbuild-alias-option";
import { describeUnsafePackageRequest } from "./package-request-check";
import { resolveSourceImport } from "./source-import-resolver";

/**
 * Resolves the target of an alias for an import in a CDN module. esbuild resolves such a target
 * in the working directory and not beside the importer, so that the project selects the
 * version of the substitute. The plugin does the same: a package is requested like an import in
 * a file of the user, and a file path is left to esbuild.
 *
 * `importPath` is the import that the alias matched, as a bare specifier. The part of it behind
 * the alias key is text of a module from a CDN, and it goes behind the target as written. With
 * a `..` segment in it, a target such as `./shims/react` or `preact/compat` would name any file
 * that the build machine can read: esbuild resolves the result on disk, in the working
 * directory. So that part is checked like the subpath of a package request, and an unsafe one
 * is a build error on the import.
 */
export async function resolveAliasedCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
  importPath: string,
  target: string,
): Promise<OnResolveResult | null | undefined> {
  const { alias, absWorkingDir } = context.build.initialOptions;
  const subpath = readAliasedSubpath(alias, importPath) ?? "";
  const unsafe = describeUnsafePackageRequest(
    { name: importPath.slice(0, importPath.length - subpath.length), version: "latest", subpath },
    importPath,
  );
  if (unsafe !== undefined) return { errors: [{ text: unsafe }] };

  const resolveDir = absWorkingDir ?? process.cwd();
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
