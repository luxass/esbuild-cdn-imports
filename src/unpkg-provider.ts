import type { UnpkgESMOptions } from "cdn-resolve";
import { buildUnpkgUrl } from "cdn-resolve";

import type {
  CdnBuildFailure,
  CdnBuildResponse,
  CdnBuildFileVariant,
  BuiltPackageUrl,
  ModuleUrlPackage,
  CdnProvider,
} from "./cdn-provider";
import { readPlainTextBuildFailureReason } from "./cdn-provider";
import { URL_RE } from "./import-specifier";
import { isCommonJsImport } from "./package-entries";
import { CdnImportsError } from "./plugin-messages";
import type { CdnBuildOptions } from "./plugin-options";

// The body of a 500 from esm.unpkg.com. It names no cause.
const UNPKG_ESM_OPAQUE_ERROR = "Internal Server Error";

// A 404 is JSON: {"error":{"code":"BUILD_FAILED","message":"Build input not found: …"}}.
function readUnpkgEsmErrorMessage(contents: Uint8Array): string | undefined {
  try {
    const body = JSON.parse(new TextDecoder().decode(contents)) as {
      error?: { message?: unknown };
    };
    const message = body.error?.message;
    return typeof message === "string" && message !== "" ? message.replace(/\.$/u, "") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads why esm.unpkg.com could not make a build. It answers 500 with no cause, and 404 with a
 * JSON body whose `error.message` names the missing build input. A URL on unpkg.com, and one
 * with `?raw`, names a published file and no build.
 */
function readUnpkgEsmBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (responseUrl.hostname !== UNPKG_ESM_HOST || responseUrl.searchParams.has("raw")) {
    return undefined;
  }
  if (status !== 500 && status !== 404) return undefined;
  const reason = readUnpkgEsmErrorMessage(contents) ?? readPlainTextBuildFailureReason(contents);
  return { reason: reason === UNPKG_ESM_OPAQUE_ERROR ? undefined : reason };
}

const UNPKG_ESM_MODULE = /^\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/u;

function readList(value: string): string[] {
  return value === "" ? [] : value.split(",");
}

function readAliasPair(pair: string): [string, string] {
  const separator = pair.indexOf(":");
  return [pair.slice(0, separator), pair.slice(separator + 1)];
}

/**
 * Reads the build of an esm.unpkg.com module URL. There a module URL is the build itself, so
 * the build settings are its query: `target`, `conditions`, `deps`, `alias`, `external`, and
 * `dev`. Two URLs with one path and two queries are two modules of the same file. A URL on
 * unpkg.com, and one with `?raw`, names a published file.
 */
function readUnpkgEsmBuildFileVariant(url: URL): CdnBuildFileVariant | undefined {
  if (url.hostname !== UNPKG_ESM_HOST || url.searchParams.has("raw")) return undefined;
  const [, name, version, subpath = ""] = UNPKG_ESM_MODULE.exec(url.pathname) ?? [];
  if (!name || !version) return undefined;

  const settings: CdnBuildOptions = {};
  const unread: string[] = [];
  const query = new URLSearchParams(url.search);
  // The order of the parameters does not change the build.
  query.sort();
  for (const [parameter, value] of query) {
    if (parameter === "target") settings.target = value;
    else if (parameter === "conditions") settings.conditions = readList(value);
    else if (parameter === "deps") settings.deps = readList(value);
    else if (parameter === "alias") {
      settings.alias = Object.fromEntries(readList(value).map(readAliasPair));
    } else if (parameter === "external") settings.external = value === "*" ? true : readList(value);
    else if (parameter === "dev") settings.dev = true;
    else unread.push(`${parameter}=${value}`);
  }
  return {
    name,
    version: decodeURIComponent(version),
    // The entry of the package has no subpath.
    file: subpath === "" ? "." : subpath,
    key: query.toString(),
    settings,
    ...(unread.length ? { unreadSettings: unread.join(" ") } : {}),
    defaultBuild: query.size === 0,
  };
}

/** The host on which UNPKG builds packages into ES modules. */
const UNPKG_ESM_HOST = "esm.unpkg.com";

const UNPKG_ESM_PACKAGE = /^\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/u;
// The package of esm.unpkg.com's substitutes for Node builtins, such as /@jspm/core@2.1.0/nodelibs/process.
// Builds name them without any option, so the plugin uses those URLs as written.
const UNPKG_ESM_NODE_SUBSTITUTES = "@jspm/core";

/** The `build.target` values that esm.unpkg.com builds for: `es2015` to `es2024`, `esnext`, and `node`. */
const UNPKG_ESM_BUILD_TARGETS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, index) => `es${2015 + index}`),
  "esnext",
  "node",
];

/** Writes the esm.unpkg.com URL of a package build in the canonical form that the CDN redirects to. */
function buildUnpkgEsmPackageUrl(specifier: string, build: CdnBuildOptions): URL {
  const url = buildUnpkgUrl(specifier, {
    conditions: build.conditions,
    esm: {
      // The options were validated against UNPKG_ESM_BUILD_TARGETS. The target stays optional:
      // esm.unpkg.com redirects its default, ?target=es2022, to the URL without it.
      target: build.target?.toLowerCase() as UnpkgESMOptions["target"],
      dev: build.dev,
      deps: build.deps,
      alias: build.alias,
      external: build.external,
    },
  });
  if (!url) throw new CdnImportsError(`Could not build an esm.unpkg.com URL for ${specifier}`);
  return url;
}

/**
 * Reads the package of an esm.unpkg.com URL such as `https://esm.unpkg.com/preact@10.26.9/hooks`.
 * A build names another package by absolute URL, so a path is a file of the build and names none.
 * Neither does a substitute for a Node builtin.
 */
function readUnpkgEsmBuiltPackageUrl(url: URL, specifier: string): BuiltPackageUrl | undefined {
  if (url.hostname !== UNPKG_ESM_HOST || !URL_RE.test(specifier)) return undefined;
  const [, name, version, subpath = ""] = UNPKG_ESM_PACKAGE.exec(url.pathname) ?? [];
  if (!name || !version || name === UNPKG_ESM_NODE_SUBSTITUTES) return undefined;
  return { name, requested: decodeURIComponent(version), subpath };
}

/** Reads the package of any unpkg.com or esm.unpkg.com URL: a build or a published file. */
function readUnpkgModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = UNPKG_ESM_PACKAGE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}

/** unpkg.com serves published files. esm.unpkg.com builds a package when its mode is `cdn-build`. */
export const unpkgProvider: CdnProvider = {
  name: "unpkg",
  label: "UNPKG",
  hosts: ["unpkg.com", UNPKG_ESM_HOST],
  buildTargets: UNPKG_ESM_BUILD_TARGETS,

  // esm.unpkg.com caches a build by its path and ignores the options of later requests, so a
  // build is only used on request.
  selectAutoMode: () => "published",
  // A build is an ES module, so require() of it gives a namespace and not the CommonJS value.
  buildsImport: ({ kind }) => !isCommonJsImport(kind),
  // esm.unpkg.com may answer with a cached build that lacks this request's options. The URL is
  // still the module ID, so that the app and every build name one module for one package.
  buildPackageUrl: buildUnpkgEsmPackageUrl,

  isBuiltModuleUrl: (url) => url.hostname === UNPKG_ESM_HOST && !url.searchParams.has("raw"),
  readBuiltPackageUrl: readUnpkgEsmBuiltPackageUrl,
  readModulePackage: readUnpkgModulePackage,
  readBuildFileVariant: readUnpkgEsmBuildFileVariant,
  readBuildFailure: readUnpkgEsmBuildFailure,
};
