import type { UnpkgESMOptions } from "cdn-resolve";
import { buildUnpkgUrl } from "cdn-resolve";

import type { BuiltPackageUrl, ModuleUrlPackage } from "../cdn-provider";
import { URL_RE } from "../import-specifier";
import { CdnImportsError } from "../plugin-error";
import type { CdnBuildOptions } from "../plugin-options";

/** The host on which UNPKG builds packages into ES modules. */
export const UNPKG_ESM_HOST = "esm.unpkg.com";

const UNPKG_ESM_PACKAGE = /^\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(\/.*)?$/u;
// The package of esm.unpkg.com's substitutes for Node builtins, such as /@jspm/core@2.1.0/nodelibs/process.
// Builds name them without any option, so the plugin uses those URLs as written.
const UNPKG_ESM_NODE_SUBSTITUTES = "@jspm/core";

/** The `build.target` values that esm.unpkg.com builds for: `es2015` to `es2024`, `esnext`, and `node`. */
export const UNPKG_ESM_BUILD_TARGETS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, index) => `es${2015 + index}`),
  "esnext",
  "node",
];

/** Writes the esm.unpkg.com URL of a package build in the canonical form that the CDN redirects to. */
export function buildUnpkgEsmPackageUrl(specifier: string, build: CdnBuildOptions): URL {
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
export function readUnpkgEsmBuiltPackageUrl(
  url: URL,
  specifier: string,
): BuiltPackageUrl | undefined {
  if (url.hostname !== UNPKG_ESM_HOST || !URL_RE.test(specifier)) return undefined;
  const [, name, version, subpath = ""] = UNPKG_ESM_PACKAGE.exec(url.pathname) ?? [];
  if (!name || !version || name === UNPKG_ESM_NODE_SUBSTITUTES) return undefined;
  return { name, requested: decodeURIComponent(version), subpath };
}

/** Reads the package of any unpkg.com or esm.unpkg.com URL: a build or a published file. */
export function readUnpkgModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = UNPKG_ESM_PACKAGE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}
