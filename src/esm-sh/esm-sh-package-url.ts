import type { ESMOptions } from "cdn-resolve";
import { buildESMUrl } from "cdn-resolve";

import type { BuiltPackageUrl, ModuleUrlPackage } from "../cdn-provider";
import { ANY_PACKAGE_VERSION } from "../package-versions";
import { CdnImportsError } from "../plugin-error";
import type { CdnBuildOptions } from "../plugin-options";

// A leading "*" marks a build that leaves every dependency external.
const ESM_SH_PACKAGE = /^\/\*?((?:@[^/@]+\/)?[^/@*]+)@([^/]+)(\/.*)?$/u;
// A build names a package that its importer does not declare with no version, such as
// /react-dom?target=es2022 for an optional peer dependency. esm.sh answers with the newest version.
const ESM_SH_UNVERSIONED_PACKAGE = /^\/\*?((?:@[^/@]+\/)?[^/@*]+)(\/.*)?$/u;
// esm.sh build output lives under a target segment: /react@19.1.0/es2022/react.mjs.
const ESM_SH_BUILD_OUTPUT = /^\/(?:es\d{4}|esnext|deno|denonext|node|X-[\w-]+)\//u;

type EsmShBuildTarget = NonNullable<NonNullable<ESMOptions["esbuild"]>["target"]>;

const ECMASCRIPT_YEAR_TARGETS = Array.from({ length: 10 }, (_, index) => `es${2015 + index}`);

/** The `build.target` values that esm.sh builds for, `es2015` to `es2024` among them; it ignores any other value without an error. */
export const ESM_SH_BUILD_TARGETS: readonly string[] = [
  ...ECMASCRIPT_YEAR_TARGETS,
  "esnext",
  "node",
  "deno",
  "denonext",
];

// Without a valid target, esm.sh selects the build from the User-Agent header: Node's fetch
// gets es2022, but undici and Bun get the Node build. Every build URL therefore names a target,
// and this one is what esm.sh's own builds name for their dependencies in a browser build.
const ESM_SH_DEFAULT_BUILD_TARGET = "es2022";

/** Writes the esm.sh URL of a package build, such as `https://esm.sh/react@19.1.0/jsx-runtime?target=es2022`; it always names a target. */
export function buildEsmShPackageUrl(specifier: string, build: CdnBuildOptions): URL {
  const url = buildESMUrl(specifier, {
    deps: build.deps,
    alias: build.alias,
    // esm.sh calls a build that inlines dependencies "standalone"; cdn-resolve calls it "bundle-deps".
    bundle: build.bundle === "bundle" ? "bundle-deps" : build.bundle,
    dev: build.dev,
    external: build.external,
    esbuild: {
      // The options were validated against ESM_SH_BUILD_TARGETS. esm.sh matches a target in
      // any case and writes it in lower case, so lower case keeps one module ID.
      target: (build.target ?? ESM_SH_DEFAULT_BUILD_TARGET).toLowerCase() as EsmShBuildTarget,
      conditions: build.conditions,
    },
  });
  if (!url) throw new CdnImportsError(`Could not build an esm.sh URL for ${specifier}`);
  return url;
}

/** Marks an esm.sh file URL with `?raw`, without which esm.sh builds any JavaScript path. */
export function toEsmShPublishedFileUrl(url: URL): URL {
  // Setting a parameter writes the whole query again, so a URL that has the mark stays as it is.
  if (url.searchParams.has("raw")) return url;
  const published = new URL(url);
  published.searchParams.set("raw", "true");
  return published;
}

/**
 * Reads the package of an esm.sh package URL with no version, such as `/react-dom?target=es2022`
 * or `/preact/compat?target=es2022`. Only a package URL has a `target`: esm.sh writes one on each
 * package URL in a build, and its substitutes for Node builtins, such as `/node/process.mjs`,
 * have none.
 */
function readUnversionedEsmShPackageUrl(url: URL): BuiltPackageUrl | undefined {
  if (!url.searchParams.has("target")) return undefined;
  const [, name, subpath = ""] = ESM_SH_UNVERSIONED_PACKAGE.exec(url.pathname) ?? [];
  if (!name || ESM_SH_BUILD_OUTPUT.test(subpath)) return undefined;
  return { name, requested: ANY_PACKAGE_VERSION, subpath };
}

/**
 * Reads the package of an esm.sh package URL such as `/react@>=18.0.0?target=es2022`; a build
 * output path names none. A package URL with no version asks for any version.
 */
export function readEsmShBuiltPackageUrl(url: URL): BuiltPackageUrl | undefined {
  // A file that was requested as published is no build, whoever names it.
  if (url.searchParams.has("raw")) return undefined;
  const [, name, version, subpath = ""] = ESM_SH_PACKAGE.exec(url.pathname) ?? [];
  if (!name || !version) return readUnversionedEsmShPackageUrl(url);
  // A build output path belongs to the package URL that re-exported it, which was planned already.
  if (ESM_SH_BUILD_OUTPUT.test(subpath)) return undefined;
  return { name, requested: decodeURIComponent(version), subpath };
}

/** Reads the package of any esm.sh module URL: a package URL, a build output path, or a published file. */
export function readEsmShModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = ESM_SH_PACKAGE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}
