import { buildJSDelivrUrl } from "cdn-resolve";

import { CdnImportsError } from "../context/plugin-messages";
import { isCommonJsImport } from "../packages/package-entries";
import { isPublishedAssetPath } from "../resolve/published-file-probe";
import { ANY_PACKAGE_VERSION } from "../versions/package-versions";
import type {
  CdnBuildFailure,
  CdnBuildResponse,
  BuiltPackageUrl,
  ModuleUrlPackage,
  CdnProvider,
  PackageRequest,
} from "./cdn-provider";
import { buildCdnPackageUrl, readPlainTextBuildFailureReason } from "./cdn-provider";

const JSDELIVR_BUILD_FAILURE_BANNER =
  /^\/\*\*\r?\n \* Failed to bundle using [^:\r\n]+: ([^\r\n]+?)\.?\r?\n/u;

// 500 is "Failed to bundle <name>@<version> as ESM.", for a syntax error among others. 404 is
// "Couldn't find the requested file.", for a path that jsDelivr has no build for. 403 is
// "Package size exceeded the configured limit of 150 MB."
const JSDELIVR_FAILED_BUILD_STATUS = new Set([500, 404, 403]);

/**
 * Reads why jsDelivr could not build a `/+esm` URL. It answers in two ways: with status 500,
 * 404, or 403 and the reason as plain text, or with status 200 and a stub that throws when the
 * bundle runs, whose banner holds the reason. A URL without `/+esm` names a published file.
 */
function readJsdelivrBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (!responseUrl.pathname.endsWith("/+esm")) return undefined;
  if (JSDELIVR_FAILED_BUILD_STATUS.has(status)) {
    return { reason: readPlainTextBuildFailureReason(contents) };
  }
  const banner = new TextDecoder().decode(contents.subarray(0, 1024));
  const reason = JSDELIVR_BUILD_FAILURE_BANNER.exec(banner)?.[1];
  return reason === undefined ? undefined : { reason };
}

const JSDELIVR_NPM_PREFIX = /^\/npm\//u;
// A build names a package that its importer does not declare with no version, such as
// /npm/react-dom/+esm for an optional peer dependency. jsDelivr answers with the newest version.
const JSDELIVR_PACKAGE_BUILD = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)(?:@([^/]+))?((?:\/.*)?)\/\+esm$/u;
const JSDELIVR_PACKAGE_FILE = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(?:\/|$)/u;
const JSDELIVR_PACKAGE_ROOT = /^\/npm\/(?:@[^/]+\/)?[^/]+$/u;

/** Removes the leading `/npm/` of a jsDelivr path, which leaves a package specifier path. */
function stripJsdelivrNpmPrefix(pathname: string): string {
  return pathname.replace(JSDELIVR_NPM_PREFIX, "/");
}

/** Writes the URL of jsDelivr's ES module build, such as `https://cdn.jsdelivr.net/npm/react@19.0.0/+esm`; it takes no settings. */
function buildJsdelivrEsmPackageUrl(specifier: string): URL {
  const url = buildJSDelivrUrl(specifier, { esm: true });
  if (!url) throw new CdnImportsError(`Could not build a jsDelivr URL for ${specifier}`);
  return url;
}

/**
 * Reads the package of a jsDelivr build URL such as `/npm/react@19.0.0/+esm`; a published file
 * names none. A build URL with no version, such as `/npm/react-dom/+esm`, asks for any version.
 */
function readJsdelivrBuiltPackageUrl(url: URL): BuiltPackageUrl | undefined {
  const [, name, version, subpath = ""] = JSDELIVR_PACKAGE_BUILD.exec(url.pathname) ?? [];
  if (!name) return undefined;
  const requested = version ? decodeURIComponent(version) : ANY_PACKAGE_VERSION;
  return { name, requested, subpath };
}

/** Reads the package of any jsDelivr npm URL: a `+esm` build or a published file. */
function readJsdelivrModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = JSDELIVR_PACKAGE_FILE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}

/** Returns the base for relative imports of a package root URL, which jsDelivr answers with the entry file and no redirect. */
function readJsdelivrRelativeImportBase(responseUrl: URL): URL | undefined {
  if (!JSDELIVR_PACKAGE_ROOT.test(responseUrl.pathname)) return undefined;
  // Keep the package segment when the response imports a sibling of that implicit entry.
  const base = new URL(responseUrl);
  base.pathname += "/";
  return base;
}

// jsDelivr only builds ES modules of JavaScript. A require(), a stylesheet import, and an asset
// such as "pkg/style.css" load the published file.
function buildsJsdelivrImport({ kind, subpath }: PackageRequest): boolean {
  if (isCommonJsImport(kind) || kind === "import-rule" || kind === "url-token") return false;
  return !isPublishedAssetPath(subpath);
}

/** jsDelivr serves published files, and builds an ES module of a package or file at `<path>/+esm`. */
export const jsdelivrProvider: CdnProvider = {
  name: "jsdelivr",
  label: "jsDelivr",
  hosts: ["cdn.jsdelivr.net"],

  selectAutoMode(_request, esbuildOptions) {
    // "/+esm" is a browser build and accepts no settings, so it cannot match a Node build or
    // custom conditions.
    const browserBuild = (esbuildOptions.platform ?? "browser") === "browser";
    const customConditions = (esbuildOptions.conditions?.length ?? 0) > 0;
    return browserBuild && !customConditions ? "cdn-build" : "published";
  },
  buildsImport: buildsJsdelivrImport,
  buildPackageUrl: buildJsdelivrEsmPackageUrl,

  isBuiltModuleUrl: (url) => url.pathname.endsWith("/+esm"),
  readBuiltPackageUrl: readJsdelivrBuiltPackageUrl,
  readModulePackage: readJsdelivrModulePackage,

  readBuildFailure: readJsdelivrBuildFailure,

  readRelativeImportBase: readJsdelivrRelativeImportBase,

  resolveSourcePath(path) {
    return path.startsWith("/npm/")
      ? buildCdnPackageUrl("jsdelivr", stripJsdelivrNpmPrefix(path))
      : undefined;
  },
};
