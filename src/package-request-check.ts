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
