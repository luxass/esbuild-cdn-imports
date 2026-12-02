// Extensions to try for CJS requires that don't specify an extension
export const CJS_EXTENSIONS = [".js", ".json", ".node", ".cjs"];

/** Matches import specifiers that are already absolute `http:` or `https:` URLs. */
export const URL_RE = /^https?:\/\//;

/** Returns the matching externals entry when the specifier is that entry or a subpath of it. */
export function isExternalImport(module: string, external: string[]) {
  if (!Array.isArray(external)) {
    throw new TypeError("external must be an array");
  }

  return external.find((it) => it === module || module.startsWith(`${it}/`));
}
