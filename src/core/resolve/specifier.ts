/** Matches import specifiers that are already absolute `http:` or `https:` URLs. */
// Case classes, not the `i` flag: esbuild 0.23 and older ignore the flags of a hook filter.
export const URL_RE = /^[Hh][Tt][Tt][Pp][Ss]?:\/\//;

const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;
// "C:\\project\\file.js" starts like a URL with the scheme "c:", and is a path of the file system.
const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/iu;

function matchesExternalPattern(pattern: string, specifier: string): boolean {
  const [prefix = "", suffix = ""] = pattern.split("*", 2);
  return (
    specifier.length >= prefix.length + suffix.length &&
    specifier.startsWith(prefix) &&
    specifier.endsWith(suffix)
  );
}

/** Tests a specifier against `external` entries: an exact name, a subpath of it, or an esbuild `*` pattern. */
export function isExternalImport(specifier: string, externals: readonly string[]): boolean {
  return externals.some((entry) =>
    entry.includes("*")
      ? matchesExternalPattern(entry, specifier)
      : entry === specifier || specifier.startsWith(`${entry}/`),
  );
}

/** Tests for a specifier such as `node:fs` or `cloudflare:email`, which names no npm package. */
export function isRuntimeSchemeImport(specifier: string): boolean {
  return (
    URL_SCHEME.test(specifier) && !URL_RE.test(specifier) && !WINDOWS_DRIVE_PATH.test(specifier)
  );
}

/**
 * Tests for a URL that a `url()` token of a stylesheet names with its host: `https://host/a.png`
 * or `//host/a.png`. esbuild keeps such a token in the output, and so does the plugin.
 */
export function isAbsoluteUrlToken(specifier: string): boolean {
  return URL_RE.test(specifier) || specifier.startsWith("//");
}

/**
 * Keeps an import with a scheme that only a runtime knows, such as `cloudflare:email`, external,
 * with a warning that says why: in a file of the user and in a package.
 */
export function keepRuntimeSchemeImportExternal(specifier: string) {
  return {
    external: true,
    path: specifier,
    warnings: [
      {
        text: `"${specifier}" is provided by the runtime, not by npm, so it was left as an external import. Add it to esbuild's "external" option to remove this warning.`,
      },
    ],
  };
}

/** The parts of one package request that go into a URL of the package. */
export interface PackageRequestText {
  name: string;
  /** An exact version, a range, or a tag. */
  version: string;
  /** The path after the package name, with its leading slash; empty for the package itself. */
  subpath: string;
}

const CONTROL_CHARACTER = /\p{Cc}/u;
// "%2e" is a dot, "%2f" a slash, and "%5c" a backslash. The URL parser reads "%2e%2e" as "..",
// and a CDN can decode the other two.
const ENCODED_PATH_CHARACTER = /%(?:2e|2f|5c)/iu;

function describeUnsafeText(text: string): string | undefined {
  if (text.includes("?")) return 'a "?"';
  if (text.includes("#")) return 'a "#"';
  if (text.includes("\\")) return "a backslash";
  if (ENCODED_PATH_CHARACTER.test(text)) return "an encoded dot, slash, or backslash";
  if (CONTROL_CHARACTER.test(text)) return "a control character";
  return undefined;
}

function describeUnsafePart({ name, version, subpath }: PackageRequestText): string | undefined {
  // A name has no "?", "#", backslash, or "%": the specifier parser accepts none of them.
  if (name.replace(/^@/u, "").split("/").includes("..")) return 'the package name is ".."';
  // A version from a URL in a CDN build is decoded, so "%2F" gives it a slash.
  const inVersion = version.includes("/") ? "a slash" : describeUnsafeText(version);
  if (inVersion !== undefined) return `the version ${JSON.stringify(version)} has ${inVersion}`;
  const inSubpath = subpath.split("/").includes("..")
    ? 'a ".." segment'
    : describeUnsafeText(subpath);
  if (inSubpath !== undefined) return `the path ${JSON.stringify(subpath)} has ${inSubpath}`;
  return undefined;
}

/**
 * Writes the build error for a package request whose name, version, or subpath cannot go into
 * a URL of that package; `undefined` when the request is safe. The text is from the user's
 * source, from a `package.json`, or from a CDN build. The URL parser reads a backslash as a
 * slash, resolves `..` and `%2e%2e`, removes tabs and line feeds, and starts the query at `?`.
 * So such text can request another package, another path on the CDN, or build settings that
 * the options did not set, while `versions`, `packages`, `exclude`, and the `resolvePackage`
 * hook see the name of this package. `specifier` is the import as the error names it.
 */
export function describeUnsafePackageRequest(
  request: PackageRequestText,
  specifier: string,
): string | undefined {
  const unsafe = describeUnsafePart(request);
  if (unsafe === undefined) return undefined;
  return `Cannot import ${JSON.stringify(specifier)}: ${unsafe}. An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.`;
}
