import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { readResolvableDependencyRequest } from "./package-versions";

// The first field that declares a package wins.
const PROJECT_DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;

/** One dependency that the project's `package.json` declares with a range that a CDN can resolve. */
export interface ProjectDependency {
  /** The package to request. For an `npm:` alias this is the package that is really published, not the name that the import writes. */
  name: string;
  /** What to request for it: the declared range, exact version, or tag; for an `npm:` alias, the range behind the alias. */
  version: string;
  /** The range as the file writes it, for the debug log. */
  range: string;
  /** The field that declares it. */
  field: (typeof PROJECT_DEPENDENCY_FIELDS)[number];
}

/** The `package.json` of the user's project, as the version rule for imports in the user's files reads it. */
export interface ProjectPackageJson {
  /** The absolute path of the file. */
  path: string;
  /** By the name that an import writes. A range that a CDN cannot resolve, such as `workspace:*`, is not declared. */
  dependencies: ReadonlyMap<string, ProjectDependency>;
}

/** Finds and reads the project's `package.json` for one plugin `setup` call, and keeps each file for one build. */
export interface ProjectPackageJsonReader {
  /**
   * Forgets the files of the last build. With a path in the `packageJson` option, reads that
   * file, relative to `workingDirectory`, and returns the text of a build error when it cannot
   * be read or is not valid.
   */
  startBuild(workingDirectory: string): Promise<string | undefined>;
  /** Reports whether the last `startBuild` gave an error; the build then fails, and nothing needs to be requested for it. */
  failedAtBuildStart(): boolean;
  /**
   * Finds the project's `package.json` for a file of the user in `importerDirectory`, which is
   * esbuild's `resolveDir`. With `packageJson: true` this is the nearest file at or above that
   * directory. That file ends the search, as in Node's package scope, also when it declares
   * nothing or is not valid. `undefined` means that nothing is declared: the option is off, no
   * file exists, the file is not valid, or the importer has no directory, as source from stdin
   * without a `resolveDir`.
   */
  findProjectPackageJson(importerDirectory: string): Promise<ProjectPackageJson | undefined>;
}

type ProjectPackageJsonRead =
  | { status: "read"; file: ProjectPackageJson }
  | { status: "missing" }
  | { status: "unusable"; reason: string };

function readProjectDependencies(manifest: object): Map<string, ProjectDependency> {
  const dependencies = new Map<string, ProjectDependency>();
  for (const field of PROJECT_DEPENDENCY_FIELDS) {
    const declared: unknown = (manifest as Record<string, unknown>)[field];
    if (typeof declared !== "object" || declared === null) continue;
    for (const [name, range] of Object.entries(declared)) {
      if (typeof range !== "string" || dependencies.has(name)) continue;
      const request = readResolvableDependencyRequest(name, range);
      if (request) dependencies.set(name, { ...request, range, field });
    }
  }
  return dependencies;
}

async function readProjectPackageJsonFile(path: string): Promise<ProjectPackageJsonRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
    return { status: "unusable", reason: String(error) };
  }
  let manifest: unknown;
  try {
    // npm accepts a byte order mark at the start of the file.
    manifest = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch (error) {
    return { status: "unusable", reason: String(error) };
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    return { status: "unusable", reason: "The file does not hold a JSON object." };
  }
  return { status: "read", file: { path, dependencies: readProjectDependencies(manifest) } };
}

/**
 * Checks the `packageJson` option and applies its default, `true`. Throws an error that names
 * the setting when the value is not valid: `null`, a number, or an empty path would otherwise
 * turn the option off, or name the working directory, without a word.
 */
export function resolveProjectPackageJsonSetting(packageJson: unknown): boolean | string {
  if (packageJson === undefined) return true;
  if (typeof packageJson === "boolean") return packageJson;
  if (typeof packageJson === "string" && packageJson !== "") return packageJson;
  throw new Error(
    `Unknown packageJson setting in the "packageJson" option: ${JSON.stringify(packageJson)}. Use true, false, or the path of a package.json file or of the directory that holds it.`,
  );
}

/** Creates the reader for the `packageJson` option: `true` finds the nearest file, a string names the file or its directory, `false` reads nothing. */
export function createProjectPackageJsonReader(
  packageJson: boolean | string,
  debugLog: (...args: any[]) => void,
): ProjectPackageJsonReader {
  // By directory: the nearest file at or above it. A directory without a file shares the
  // answer of its parent, so each file is read once in a build.
  let nearestByDirectory = new Map<string, Promise<ProjectPackageJson | undefined>>();
  let namedFile: ProjectPackageJson | undefined;
  let startFailed = false;

  function findNearestProjectPackageJson(directory: string) {
    let nearest = nearestByDirectory.get(directory);
    if (!nearest) {
      nearest = readNearestProjectPackageJson(directory);
      nearestByDirectory.set(directory, nearest);
    }
    return nearest;
  }

  async function readNearestProjectPackageJson(
    directory: string,
  ): Promise<ProjectPackageJson | undefined> {
    const path = join(directory, "package.json");
    const read = await readProjectPackageJsonFile(path);
    if (read.status === "read") return read.file;
    if (read.status === "missing") {
      const parent = dirname(directory);
      // The file system root is its own parent.
      return parent === directory ? undefined : findNearestProjectPackageJson(parent);
    }
    debugLog("Ignored the project's package.json, which cannot be used:", {
      packageJson: path,
      reason: read.reason,
    });
    return undefined;
  }

  // Gives the file, or the reason why it cannot be used, which starts with the path that was read.
  async function readNamedProjectPackageJson(path: string): Promise<ProjectPackageJson | string> {
    // The option may name the directory that holds the file.
    const namesDirectory = await stat(path).then(
      (stats) => stats.isDirectory(),
      () => false,
    );
    const file = namesDirectory ? join(path, "package.json") : path;
    const read = await readProjectPackageJsonFile(file);
    if (read.status === "read") return read.file;
    return `${file}. ${read.status === "missing" ? "The file does not exist." : read.reason}`;
  }

  return {
    async startBuild(workingDirectory) {
      nearestByDirectory = new Map();
      namedFile = undefined;
      startFailed = false;
      if (typeof packageJson !== "string") return undefined;
      const read = await readNamedProjectPackageJson(resolve(workingDirectory, packageJson));
      if (typeof read !== "string") {
        namedFile = read;
        return undefined;
      }
      startFailed = true;
      return `Cannot read the package.json that the "packageJson" option names: ${read}`;
    },
    failedAtBuildStart: () => startFailed,
    async findProjectPackageJson(importerDirectory) {
      if (packageJson === false) return undefined;
      if (packageJson !== true) return namedFile;
      // Source from stdin without a `resolveDir`, or from another plugin's namespace, has no directory.
      if (!isAbsolute(importerDirectory)) return undefined;
      return findNearestProjectPackageJson(importerDirectory);
    },
  };
}
