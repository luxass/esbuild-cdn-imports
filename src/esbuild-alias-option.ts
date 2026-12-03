import { isAbsolute } from "node:path";

import type { BuildOptions } from "esbuild";

/**
 * Applies esbuild's `alias` option to an import path, as esbuild does: a key replaces the
 * import path that equals it, and the start of an import path that names a subpath of it. With
 * `{ react: "preact/compat" }`, `react` becomes `preact/compat` and `react/jsx-runtime` becomes
 * `preact/compat/jsx-runtime`. The longest key that matches wins. `undefined` means that no key
 * matches.
 *
 * The plugin must do this itself. esbuild applies `alias` in its own resolver, which runs after
 * the plugins, and this plugin resolves each package import before that.
 */
export function applyEsbuildAlias(
  alias: BuildOptions["alias"],
  importPath: string,
): string | undefined {
  const key = findEsbuildAliasKey(alias, importPath);
  if (key === undefined) return undefined;
  return alias?.[key] + importPath.slice(key.length);
}

function findEsbuildAliasKey(alias: BuildOptions["alias"], importPath: string): string | undefined {
  let longestKey: string | undefined;
  for (const key of Object.keys(alias ?? {})) {
    const matches = importPath === key || importPath.startsWith(`${key}/`);
    if (matches && (longestKey === undefined || key.length > longestKey.length)) longestKey = key;
  }
  return longestKey;
}

/**
 * Reads the part of an import path that follows the key of the alias that matches it:
 * `/jsx-runtime` for `react/jsx-runtime` and the key `react`, and an empty string for `react`.
 * `undefined` means that no key matches. The key is text of the options. This part is text of
 * the import, and esbuild's `alias` puts it behind the target as written.
 */
export function readAliasedSubpath(
  alias: BuildOptions["alias"],
  importPath: string,
): string | undefined {
  const key = findEsbuildAliasKey(alias, importPath);
  return key === undefined ? undefined : importPath.slice(key.length);
}

/** Tests whether the target of an alias is a file path, which esbuild resolves, and not a package. */
export function isAliasedFilePath(target: string): boolean {
  return target.startsWith(".") || isAbsolute(target);
}
