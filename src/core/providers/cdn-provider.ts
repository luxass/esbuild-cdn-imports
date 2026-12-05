import { normalize } from "node:path/posix";

import { normalizeCdnUrl } from "cdn-resolve";
import type { BuildOptions, OnResolveArgs } from "esbuild";

import type { CdnBuildOptions, CdnName } from "../options/plugin-options";

/** One import of an npm package, before its version is chosen; a plan is made for each. */
export interface PackageRequest {
  name: string;
  /** The path after the package name, with its leading slash; empty for the package itself. */
  subpath: string;
  kind: OnResolveArgs["kind"];
}

/** The two ways to request a package; the `auto` mode always resolves to one of them. */
export type ResolvedPackageMode = "cdn-build" | "published";

/** The package that a URL in a provider's build names, such as `/npm/react@19.0.0/jsx-runtime/+esm`. */
export interface BuiltPackageUrl {
  name: string;
  /** The version, tag, or range in the URL, decoded; the range `*` for a URL with no version. */
  requested: string;
  /** The path after the version, with its leading slash and without the provider's build suffix. */
  subpath: string;
}

/** The package and version in the path of a module URL, such as `zustand@5.1.0` in `/zustand@5.1.0/es2022/zustand.mjs`. */
export interface ModuleUrlPackage {
  name: string;
  /** The version, tag, or range in the URL, decoded. */
  version: string;
}

/** The response to a module request as a provider reads it, to tell whether the CDN could not make a build. */
export interface CdnBuildResponse {
  /** The URL after redirects. */
  responseUrl: URL;
  /** The HTTP status. A 500 here is the last of three tries. */
  status: number;
  /** The body, also of a response that is not OK: a CDN writes the reason of a failed build there. */
  contents: Uint8Array;
}

/** A build that the CDN could not make, as its response says. */
export interface CdnBuildFailure {
  /** The CDN's own words without a final period, such as `could not resolve build entry`; absent when the CDN gives none. */
  reason?: string;
}

/** The build that a module URL of a CDN belongs to, and the file of the package that the module holds. */
export interface CdnBuildFileVariant {
  name: string;
  /** The version in the URL, decoded. */
  version: string;
  /**
   * The file of the package, without what a build adds to its path and name. Two modules with
   * one package, version, and file hold the same code, and each has its own state.
   */
  file: string;
  /** The part of the URL that the build settings wrote: equal for two modules of one build, and different for two builds. */
  key: string;
  /** The build settings that the URL shows, for the words of a report and for the `packages` entry that it names. */
  settings: CdnBuildOptions;
  /** Settings in the URL that the provider cannot read, as the URL writes them. */
  unreadSettings?: string;
  /** Whether this is the build that the CDN makes for a browser when a request names no setting. */
  defaultBuild: boolean;
}

/** What the plugin must know about one CDN: when it builds a package, and how to write and read its URLs. */
export interface CdnProvider {
  /** The `cdn` option value that selects this provider. */
  readonly name: CdnName;
  /** The CDN's name as build warnings write it, such as `jsDelivr`. */
  readonly label: string;
  /** Host names whose URLs this provider serves. */
  readonly hosts: readonly string[];
  /** The `build.target` values that the CDN accepts, in lower case; absent when its builds take no target. */
  readonly buildTargets?: readonly string[];
  /** Chooses the mode for `mode: "auto"` and an import that the CDN can build: a build only where it matches the esbuild build, so never for a Node build. */
  selectAutoMode: (
    request: PackageRequest,
    esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
  ) => ResolvedPackageMode;
  /** Reports whether the CDN has a build for this import; every mode uses published files when it has none. Never true for a `require()`: a build is an ES module, whose namespace is not the CommonJS value. A `require()` of a shared package reaches a build through a CommonJS view, which the plan of an `import` decides. */
  buildsImport: (request: PackageRequest) => boolean;
  /** Writes the URL of the CDN's build for `name@version/subpath`; that URL is the module ID. Throws when the specifier is no valid URL path. */
  buildPackageUrl: (specifier: string, build: CdnBuildOptions) => URL;
  /** Marks a file URL so that the CDN serves the published file and not a build of it; absent when file URLs need no mark. */
  toPublishedFileUrl?: (url: URL) => URL;
  /** Reports whether a response URL is the provider's own build, whose imports name packages and build files by URL. */
  isBuiltModuleUrl: (url: URL) => boolean;
  /**
   * Reads the package that a URL in a build names, so that the plugin can request it by that
   * package's own plan. `specifier` is the import as the build wrote it. A build output path, a
   * published file, and a runtime substitute for a Node builtin name none and are used as written.
   */
  readBuiltPackageUrl: (url: URL, specifier: string) => BuiltPackageUrl | undefined;
  /** Reads the package that any module URL of this CDN belongs to, a build or a published file, so that a report can name the importing package. */
  readModulePackage: (url: URL) => ModuleUrlPackage | undefined;
  /**
   * Reads the build that a module URL belongs to, so that the plugin can report one file of a
   * package that is in the bundle from two builds. `undefined` for a URL that holds no code of
   * a build: a published file, and a package URL that only re-exports a build file. Absent when
   * the CDN has one build for each file, as jsDelivr has.
   */
  readBuildFileVariant?: (url: URL) => CdnBuildFileVariant | undefined;
  /**
   * Reads whether a response says that the CDN could not make the build that the URL names: a
   * status such as 500 or 404 for a build URL, or a stub that jsDelivr serves with status 200.
   * `undefined` for any other response, also for a failed request of a published file.
   */
  readBuildFailure: (response: CdnBuildResponse) => CdnBuildFailure | undefined;
  /** Returns the URL that relative imports of a response resolve against, when it is not the response URL. */
  readRelativeImportBase?: (responseUrl: URL) => URL | undefined;
  /** Resolves a root-relative path from the provider's own pages, such as jsDelivr's `/npm/pkg@1.0.0/+esm`, in the user's files. */
  resolveSourcePath?: (path: string) => string | undefined;
}

const MAX_REASON_LENGTH = 300;

/**
 * Reads the reason that a CDN wrote as plain text into the body of a failed build response, such
 * as esm.sh's `could not resolve build entry`: the first line, without a final period, and at
 * most 300 characters. `undefined` for an empty body and for an HTML error page.
 */
export function readPlainTextBuildFailureReason(contents: Uint8Array): string | undefined {
  const text = new TextDecoder().decode(contents.subarray(0, 4 * MAX_REASON_LENGTH)).trim();
  const [firstLine = ""] = text.split(/\r?\n/u, 1);
  const reason = firstLine.trim().replace(/\.$/u, "");
  if (reason === "" || reason.startsWith("<")) return undefined;
  return reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason;
}

/** Builds the absolute URL of a published file for an npm path such as `name@version/file`, slash-led or not. */
export function buildCdnPackageUrl(cdn: CdnName, path: string): string {
  // first normalize the path using posix style
  const normalized = normalize(path);

  // convert backslashes to forward slashes and remove duplicate slashes
  const normalizedPath = normalized.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");

  // ensure we have exactly one leading slash
  const withLeadingSlash = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;

  // A module ID is compared as a string, so "^" must be encoded the way a response URL is.
  return new URL(normalizeCdnUrl(cdn, withLeadingSlash)).href;
}

/** Reads one alias of a CDN build URL, written `from:to` as in `react:preact/compat`. */
export function readAliasPair(pair: string): [string, string] {
  const separator = pair.indexOf(":");
  return [pair.slice(0, separator), pair.slice(separator + 1)];
}
