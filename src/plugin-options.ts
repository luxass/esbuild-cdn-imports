import type { Loader, OnResolveArgs, PluginBuild } from "esbuild";

import { resolvePackageVersionLockfileSettings } from "./package-version-lockfile";
import { validateCdnImportsOptions } from "./plugin-options-validation";

/** The CDN that serves a package: `esm` is esm.sh, `jsdelivr` is cdn.jsdelivr.net, `unpkg` is unpkg.com. */
export type CdnName = "esm" | "jsdelivr" | "unpkg";

/**
 * How a package is requested. `cdn-build` asks the CDN to bundle the package into an ES module.
 * `published` reads the files that the author published to npm. `auto` lets the CDN's rules
 * choose, and never selects a build for a Node build. A `require()` gets published files in
 * every mode, because a build is an ES module.
 */
export type PackageMode = "auto" | "cdn-build" | "published";

/** Settings for a CDN build. Ignored for published files, and not allowed on jsDelivr. */
export interface CdnBuildOptions {
  /**
   * The JavaScript target of the build, such as `"es2020"` or `"node"`. esm.sh accepts `es2015`
   * to `es2024`, `esnext`, `node`, `deno`, and `denonext`. UNPKG accepts `es2015` to `es2024`,
   * `esnext`, and `node`. Any other value is an error.
   * @default "node" when esbuild's `platform` is `"node"`; otherwise `"es2022"` on esm.sh, and UNPKG's own default.
   * In `auto` mode a Node build uses published files, so `"node"` applies with `mode: "cdn-build"`.
   */
  target?: string;

  /**
   * Export conditions for the build, such as `["worker"]`.
   * @default esbuild's `conditions` option, when it is set and not empty.
   */
  conditions?: string[];

  /**
   * Builds dependencies against these versions, such as `["react@19.1.0"]`.
   */
  deps?: string[];

  /**
   * Replaces one dependency with another in the build, such as `{ react: "preact/compat" }`.
   */
  alias?: Record<string, string>;

  /**
   * Requests a development build, such as React's build with warnings.
   * @default false
   */
  dev?: boolean;

  /**
   * Leaves these dependencies as bare imports in the build, such as `["react"]`. `true` means all.
   * List them in esbuild's `external` option too, or the plugin resolves them again.
   */
  external?: true | string[];

  /**
   * esm.sh only: `"bundle"` inlines dependencies, `"no-bundle"` keeps every file separate.
   * @default unset: esm.sh inlines only the files that the package does not export.
   */
  bundle?: "bundle" | "no-bundle";
}

/**
 * What the plugin does when a build contains a package twice: as two versions of a package that
 * the app and a library must share, or as a CDN build and as published files. `warn` adds a
 * build warning, `error` fails the build, `ignore` is silent.
 */
export type DuplicatesReport = "warn" | "error" | "ignore";

/** The object form of the `lockfile` option, which also has `frozen`. */
export interface LockfileOptions {
  /**
   * The path of the lockfile. A relative path starts at esbuild's `absWorkingDir`, or at the
   * current directory.
   * @default "cdn-imports-lock.json"
   */
  path?: string;

  /**
   * For CI: a tag or range that has no entry in the lockfile is a build error, and the plugin
   * never writes the file.
   * @default false
   */
  frozen?: boolean;
}

/** How one package is requested; each field overrides the global option of the same name. */
export interface PackageSettings {
  /**
   * The CDN for this package.
   * @default the global `cdn` option
   */
  cdn?: CdnName;

  /**
   * The mode for this package.
   * @default the global `mode` option
   */
  mode?: PackageMode;

  /**
   * Build settings for this package. They are merged key by key over the global `build` option.
   */
  build?: CdnBuildOptions;
}

export interface Options {
  /**
   * The CDN to use for resolving imports.
   * @default "esm"
   */
  cdn?: CdnName;

  /**
   * How packages are requested. `"auto"` uses a CDN build where the CDN can make one that
   * matches the esbuild build, and published files otherwise: for a Node build, and on UNPKG.
   * A `require()` gets published files in every mode. Example: `mode: "published"`.
   * @default "auto"
   */
  mode?: PackageMode;

  /**
   * Settings for CDN builds, such as `{ target: "es2020", deps: ["react@19.1.0"] }`.
   * jsDelivr builds accept no settings, so this option is an error with `cdn: "jsdelivr"`.
   */
  build?: CdnBuildOptions;

  /**
   * Versions to use for certain packages: an exact version, a range, or a tag.
   * Example: `{ react: "19.1.0" }`. For an import in your own files, a package without an entry
   * uses the version in the import, then the range in your project's `package.json` (see
   * `packageJson`), then `latest`.
   */
  versions?: Record<string, string>;

  /**
   * Reads the versions of your own imports from your project's `package.json`. An import with
   * no version and no `versions` pin requests the range that the file declares for the package
   * in `dependencies`, `devDependencies`, `optionalDependencies`, or `peerDependencies`, in that
   * order. `true` uses the nearest `package.json` at or above the directory of the importing
   * file. A string is the path of a `package.json`, or of the directory that holds it, relative
   * to esbuild's `absWorkingDir` or the current directory; the build fails when that file
   * cannot be read. `false` reads no file. `overrides` and `resolutions` are not read.
   * Example: `packageJson: "./packages/app"`.
   * @default true
   */
  packageJson?: boolean | string;

  /**
   * Records the exact version that each tag or range got, such as `"react@^19.1.0": "19.3.1"`,
   * in a JSON file, and uses that version in later builds with no request for the tag or range.
   * So a new release of a package does not change your bundle. `true` uses
   * `cdn-imports-lock.json` in esbuild's `absWorkingDir`, or in the current directory. A string
   * is the path of the file, relative to the same directory. The object form also has `frozen`,
   * for CI: a tag or range without an entry is then a build error, and the file is never
   * written. A `versions` pin and a version in the import win over an entry. To update a
   * package, delete its entries or the file. The file holds no integrity hashes.
   * Example: `lockfile: { frozen: Boolean(process.env.CI) }`.
   * @default false
   */
  lockfile?: boolean | string | LockfileOptions;

  /**
   * Settings for single packages. A key is a package name or a pattern with `*`, such as
   * `@scope/*`. An exact name wins over a pattern, and the longest pattern wins over a shorter one.
   * Example: `{ "react-dom": { mode: "published" } }`.
   */
  packages?: Record<string, PackageSettings>;

  /**
   * What to do when the bundle contains a package twice: as two versions, or as a CDN build and
   * as published files. Two versions are reported for a shared package only: one that your own
   * files import, that your project's `package.json` declares, that a package declares as a
   * peer dependency, or that `versions` pins. Each report names the package, who imports each
   * copy, and the option that gives one copy.
   * Example: `duplicates: "error"` fails the build.
   * @default "warn"
   */
  duplicates?: DuplicatesReport;

  /**
   * Exclude certain packages from being resolved by the CDN.
   * esbuild resolves them, for example from the local `node_modules`.
   * @default []
   */
  exclude?: string[];

  /**
   * The loader to use for files, that doesn't have a known file extension.
   * When unset, the response content type selects `json` or `css`, and anything else is `js`.
   * @default js
   */
  defaultLoader?: Loader;

  /**
   * A callback that is called when a relative import is encountered.
   * @param {OnResolveArgs} args The arguments passed to the `onResolve` callback.
   * @param {PluginBuild} build The `PluginBuild` instance.
   * @returns {ReturnType<Parameters<PluginBuild["onResolve"]>[1]>} The result of the `onResolve` callback.
   */
  relativeImportsHandler?: (
    args: OnResolveArgs,
    build: PluginBuild,
  ) => ReturnType<Parameters<PluginBuild["onResolve"]>[1]>;

  /**
   * Enable debug logging
   * @default false
   */
  debug?: boolean;
}

/** Plugin options after validation, with defaults applied; `packages` is still unmerged. */
export type ResolvedCdnImportsOptions = ReturnType<typeof resolveCdnImportsOptions>;

/** Applies option defaults; throws when an option is invalid or was removed in version 3. */
export function resolveCdnImportsOptions(options?: Options) {
  validateCdnImportsOptions(options);
  const cdn: CdnName = options?.cdn ?? "esm";
  const mode: PackageMode = options?.mode ?? "auto";
  const build: CdnBuildOptions = options?.build ?? {};
  const duplicates: DuplicatesReport = options?.duplicates ?? "warn";
  return {
    cdn,
    mode,
    build,
    // No prototype, so that a package named "constructor" does not read Object.prototype.
    versions: Object.assign(Object.create(null) as Record<string, string>, options?.versions),
    packages: Object.assign(
      Object.create(null) as Record<string, PackageSettings>,
      options?.packages,
    ),
    duplicates,
    packageJson: options?.packageJson ?? true,
    // `undefined` when the option is off.
    lockfile: resolvePackageVersionLockfileSettings(options?.lockfile),
    exclude: options?.exclude || [],
    // Left unset unless the user chose one, so that the content type can decide instead.
    defaultLoader: options?.defaultLoader,
    relativeImportsHandler: options?.relativeImportsHandler,
    debug: options?.debug || false,
  };
}
