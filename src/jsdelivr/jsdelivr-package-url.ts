import { buildJSDelivrUrl } from "cdn-resolve";

import type { BuiltPackageUrl, ModuleUrlPackage } from "../cdn-provider";

const JSDELIVR_NPM_PREFIX = /^\/npm\//u;
const JSDELIVR_PACKAGE_BUILD = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)((?:\/.*)?)\/\+esm$/u;
const JSDELIVR_PACKAGE_FILE = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(?:\/|$)/u;
const JSDELIVR_PACKAGE_ROOT = /^\/npm\/(?:@[^/]+\/)?[^/]+$/u;

/** Removes the leading `/npm/` of a jsDelivr path, which leaves a package specifier path. */
export function stripJsdelivrNpmPrefix(pathname: string): string {
  return pathname.replace(JSDELIVR_NPM_PREFIX, "/");
}

/** Writes the URL of jsDelivr's ES module build, such as `https://cdn.jsdelivr.net/npm/react@19.0.0/+esm`; it takes no settings. */
export function buildJsdelivrEsmPackageUrl(specifier: string): URL {
  const url = buildJSDelivrUrl(specifier, { esm: true });
  if (!url) throw new Error(`Could not build a jsDelivr URL for ${specifier}`);
  return url;
}

/** Reads the package of a jsDelivr build URL such as `/npm/react@19.0.0/+esm`; a published file names none. */
export function readJsdelivrBuiltPackageUrl(url: URL): BuiltPackageUrl | undefined {
  const [, name, version, subpath = ""] = JSDELIVR_PACKAGE_BUILD.exec(url.pathname) ?? [];
  if (!name || !version) return undefined;
  return { name, requested: decodeURIComponent(version), subpath };
}

/** Reads the package of any jsDelivr npm URL: a `+esm` build or a published file. */
export function readJsdelivrModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = JSDELIVR_PACKAGE_FILE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}

/** Returns the base for relative imports of a package root URL, which jsDelivr answers with the entry file and no redirect. */
export function readJsdelivrRelativeImportBase(responseUrl: URL): URL | undefined {
  if (!JSDELIVR_PACKAGE_ROOT.test(responseUrl.pathname)) return undefined;
  // Keep the package segment when the response imports a sibling of that implicit entry.
  const base = new URL(responseUrl);
  base.pathname += "/";
  return base;
}
