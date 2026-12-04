import type { ImportKind, Loader, OnResolveArgs, PluginBuild } from "esbuild";

import type { CacheOptions } from "./cdn-response-cache";
import { resolveCdnResponseCacheSettings } from "./cdn-response-cache";
import type { NetworkOptions } from "./network-policy";
import { resolveNetworkPolicy } from "./network-policy";
import { resolvePackageVersionLockfileSettings } from "./package-version-lockfile";
import { validateCdnImportsOptions } from "./plugin-options-validation";
import type { LimitsOptions } from "./request-limits";
import { resolveRequestLimits } from "./request-limits";

/** The CDN that serves a package: `esm` is esm.sh, `jsdelivr` is cdn.jsdelivr.net, `unpkg` is unpkg.com. */
export type CdnName = "esm" | "jsdelivr" | "unpkg";

/**
 * How a package is requested. `cdn-build` asks the CDN to bundle the package into an ES module.
 * `published` reads the files that the author published to npm. `auto` lets the CDN's rules
 * choose, and never selects a build for a Node build. When the CDN cannot make a build that
 * `auto` chose, the plugin loads the published files in its place and reports a warning; with
 * `cdn-build` the failed build stays. A `require()` gets published files in every mode, because
 * a build is an ES module. The exception is a `require()` of a shared package where an `import`
 * gets a CDN build: it gets a CommonJS view of that build, so that the bundle holds one instance.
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
 * the app and a library must share, as a CDN build and as published files, or as two CDN builds
 * with different build settings. `warn` adds a build warning, `error` fails the build, `ignore`
 * is silent.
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

/**
 * One package request as the `resolvePackage` hook sees it, before the plugin selects the exact
 * version and makes the plan. Each call gets an object of its own.
 */
export interface PackageResolveRequest {
  /**
   * The name of the package on npm, such as `"react"` or `"@scope/name"`. For an `npm:` alias
   * this is the package that the alias names.
   */
  name: string;

  /**
   * The requested version after `versions` pins and the range of your project's `package.json`:
   * an exact version, a range, or a tag, such as `"19.1.0"`, `"^19.0.0"`, or `"latest"`. It is
   * not yet the exact version that the build gets.
   */
  version: string;

  /** The path after the package name with its leading slash, such as `"/hooks"`; `""` for the package itself. */
  subpath: string;

  /** How the import is written, as esbuild names it: `"import-statement"`, `"require-call"`, `"dynamic-import"`, `"import-rule"`, and so on. */
  kind: ImportKind;

  /** Who imports the package: a file of yours, or a module that the plugin loaded from a CDN. */
  importer:
    | {
        type: "user-file";
        /**
         * The file as esbuild names it for plugins: an absolute path for a file on disk. Source
         * from esbuild's `stdin` option is named `"<stdin>"`, or by its `sourcefile` value.
         */
        path: string;
      }
    | {
        type: "cdn-module";
        /** The URL of the importing module, after redirects. */
        url: string;
        /**
         * The package that the importing module belongs to, when the plugin knows it: from the
         * `package.json` of published files, or else from the URL of the module. A URL that you
         * wrote yourself can name a tag or a range as the version.
         */
        package?: { name: string; version: string };
      };

  /**
   * What the plan uses if the hook returns nothing: the global `cdn`, `mode`, and `build`
   * options with the matching `packages` entry applied. `mode` is the configured value, so
   * `"auto"` is still `"auto"`, and `build` has no defaults from esbuild's options.
   */
  settings: { cdn: CdnName; mode: PackageMode; build: CdnBuildOptions };
}

/**
 * What the `resolvePackage` hook returns to change one package request. Each field wins over
 * the `packages` and `versions` options and over the range of your project's `package.json`.
 * `url` and `external` end the request, so the plugin reads no other field beside them.
 */
export interface PackageResolveOverride {
  /**
   * The version to request in place of `request.version`: an exact version, a range, or a tag.
   * The plugin then selects the exact version as for any request, and applies no `versions`
   * pin to it. An exact version is used as written, also for a URL in a CDN build, where an
   * exact version otherwise gives way to a version that the build already has.
   */
  version?: string;

  /**
   * The CDN for this request.
   * @default `request.settings.cdn`
   */
  cdn?: CdnName;

  /**
   * The mode for this request.
   * @default `request.settings.mode`
   */
  mode?: PackageMode;

  /**
   * Build settings for this request. They are merged key by key over `request.settings.build`.
   * Not allowed when the CDN of the request is jsDelivr.
   */
  build?: CdnBuildOptions;

  /**
   * Use this URL as the module, as written, such as `"https://example.com/react.js"`. It must
   * be an absolute `http:` or `https:` URL, on any host. The plugin selects no version and
   * makes no plan. Not allowed together with `external: true`.
   */
  url?: string;

  /**
   * `true` leaves the import in the bundle as an external import, with the specifier as
   * written. For a URL in a CDN build, the specifier is the package name and subpath.
   * @default false
   */
  external?: boolean;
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
   * A `require()` gets published files in every mode, except that a `require()` of a shared
   * package gets a CommonJS view of the CDN build that an `import` of it gets. A shared package
   * is one that your files import, that your `package.json` declares, that a published package
   * declares as a peer dependency, or that `versions` pins. In `"auto"` mode, published files also
   * replace a CDN build that the CDN cannot make, with a warning. `"cdn-build"` keeps such a
   * failure: a load error, or jsDelivr's stub that throws when the bundle runs.
   * Example: `mode: "published"`.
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
   * A function that the plugin calls for every package request, before it selects the exact
   * version and makes the plan: for an import in your own files, for an import in a module from
   * a CDN, and for a package URL in a CDN build. What it returns wins over `packages`,
   * `versions`, and the range of your project's `package.json`. Return nothing to leave the
   * request as it is. The function can be `async`, and its calls can then overlap. No answer
   * is kept: each request calls it again. It sees the importer, so it can request one package
   * in two ways; the `duplicates` report then says so. An import that `exclude` or esbuild's
   * `external` option matches does not reach it.
   * Example: `(request) => request.name.startsWith("@scope/") ? { cdn: "unpkg" } : undefined`.
   */
  resolvePackage?: (
    request: PackageResolveRequest,
  ) =>
    | PackageResolveOverride
    | undefined
    | void
    | Promise<PackageResolveOverride | undefined | void>;

  /**
   * What to do when the bundle contains a package twice: as two versions, as a CDN build and as
   * published files, or as two CDN builds with different build settings. Two versions and two
   * builds are reported for a shared package only: one that your own files import, that your
   * project's `package.json` declares, that a package declares as a peer dependency, or that
   * `versions` pins. Each report names the package, who imports each copy, and the option that
   * gives one copy.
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

  /**
   * Which URLs the plugin can request: `hosts` (`"any"`, `"cdn"`, or a list of host names) and
   * `protocols`. The plugin checks each request and each step of a redirect. A refused request
   * is a build error on the import. Set `hosts` in a service that bundles code of its users.
   * Example: `network: { hosts: "cdn" }`.
   * @default { hosts: "any", protocols: ["https:"] }
   */
  network?: NetworkOptions;

  /**
   * How much one build can spend on requests: `requestTimeout`, `buildTimeout`, `maxRequests`,
   * `maxResponseBytes`, `maxTotalBytes`, `maxUrlLength`, `maxRedirects`, and
   * `concurrentRequests`. A build that reaches a limit fails with an error that names the limit.
   * Example: `limits: { maxRequests: 500, buildTimeout: 60_000 }`.
   */
  limits?: LimitsOptions;

  /**
   * Keeps CDN answers that can never change, so that a rebuild or a later build does not
   * request them again: a file of an exact package version, and an answer marked `immutable`.
   * An answer for a tag or a range, an error, and a 404 are never kept; the `lockfile` option
   * keeps the versions of tags and ranges. By default the plugin keeps answers
   * in memory for the life of the plugin instance, so a watch or serve rebuild requests only
   * tags and ranges. `true` also keeps them on disk, in `node_modules/.cache/esbuild-plugin-cdn-imports`
   * or in your user cache directory; a string names the directory. The object form has `dir`
   * and `offline`, which allows no network request: for CI with a lockfile. `false` keeps
   * nothing. To clear the disk cache, delete its directory.
   * Example: `cache: { dir: ".cache/cdn", offline: Boolean(process.env.CI) }`.
   * @default in memory only
   */
  cache?: boolean | string | CacheOptions;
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
    // `undefined` when there is no hook, so that a request without one takes no extra step.
    resolvePackage: options?.resolvePackage,
    exclude: options?.exclude || [],
    // Left unset unless the user chose one, so that the content type can decide instead.
    defaultLoader: options?.defaultLoader,
    relativeImportsHandler: options?.relativeImportsHandler,
    debug: options?.debug || false,
    // Both check their value and throw an error that names the setting.
    network: resolveNetworkPolicy(options?.network),
    limits: resolveRequestLimits(options?.limits),
    // Checks its value and throws an error that names the setting.
    cache: resolveCdnResponseCacheSettings(options?.cache),
  };
}
