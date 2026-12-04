import { Buffer } from "node:buffer";

import type { ESMOptions } from "cdn-resolve";
import { buildESMUrl } from "cdn-resolve";

import type {
  CdnBuildFailure,
  CdnBuildResponse,
  CdnBuildFileVariant,
  BuiltPackageUrl,
  ModuleUrlPackage,
  CdnProvider,
} from "./cdn-provider";
import { readPlainTextBuildFailureReason } from "./cdn-provider";
import { isCommonJsImport } from "./package-entries";
import { ANY_PACKAGE_VERSION } from "./package-versions";
import { CdnImportsError } from "./plugin-messages";
import type { CdnBuildOptions } from "./plugin-options";

/**
 * Reads why esm.sh could not make a build. It answers 500 with the build error as plain text,
 * and 404 with `could not resolve build entry`, as for a package whose entry is a JSON file. A
 * request with `?raw` is for a published file and names no build.
 */
function readEsmShBuildFailure({
  responseUrl,
  status,
  contents,
}: CdnBuildResponse): CdnBuildFailure | undefined {
  if (responseUrl.searchParams.has("raw")) return undefined;
  if (status !== 500 && status !== 404) return undefined;
  return { reason: readPlainTextBuildFailureReason(contents) };
}

// A build file: /react@19.1.0/es2022/react.mjs. A leading "*" marks a build that leaves every
// dependency external. "X-<base64url>" holds the settings of the build. The file of a
// development build ends in ".development.mjs".
const ESM_SH_BUILD_FILE =
  /^\/(\*)?((?:@[^/@]+\/)?[^/@*]+)@([^/]+)\/(?:X-([\w-]+)\/)?(es\d{4}|esnext|deno|denonext|node)\/(.+?)(\.development)?\.mjs$/u;

function readAliasPair(pair: string): [string, string] {
  const separator = pair.indexOf(":");
  return [pair.slice(0, separator), pair.slice(separator + 1)];
}

/**
 * Decodes the `X-` segment of a build path into build settings. The text has one line for each
 * setting: `c` and the conditions, `d` and the deps, `e` and the externals, `a` and the aliases,
 * each as a list with commas, such as `dreact@19.1.0` and `cworker`. A line that starts with
 * another letter is returned as written.
 */
function readEsmShBuildPathSettings(encoded: string): {
  settings: CdnBuildOptions;
  unread: string[];
} {
  const settings: CdnBuildOptions = {};
  const unread: string[] = [];
  for (const line of Buffer.from(encoded, "base64url").toString("utf8").split("\n")) {
    const values = line.slice(1).split(",");
    if (line.startsWith("c")) settings.conditions = values;
    else if (line.startsWith("d")) settings.deps = values;
    else if (line.startsWith("e")) settings.external = values;
    else if (line.startsWith("a")) settings.alias = Object.fromEntries(values.map(readAliasPair));
    else if (line !== "") unread.push(line);
  }
  return { settings, unread };
}

/**
 * Reads the build of an esm.sh build file from its path: the target, the settings in the `X-`
 * segment, and whether it is a development build. Only a build file names a build. A package
 * URL such as `/react@19.1.0?target=node` re-exports one and holds no state, and a URL with
 * `?raw` is a published file.
 */
function readEsmShBuildFileVariant(url: URL): CdnBuildFileVariant | undefined {
  if (url.searchParams.has("raw")) return undefined;
  const match = ESM_SH_BUILD_FILE.exec(url.pathname);
  if (!match) return undefined;
  const [, externalAll, name, version, encoded, target, file, development] = match;
  if (!name || !version || !target || !file) return undefined;

  const { settings, unread } = encoded
    ? readEsmShBuildPathSettings(encoded)
    : { settings: {}, unread: [] };
  if (externalAll) settings.external = true;
  if (development) settings.dev = true;
  return {
    name,
    version: decodeURIComponent(version),
    file: `${file}.mjs`,
    key: [externalAll ?? "", encoded ?? "", target, development ?? ""].join("/"),
    settings: { target, ...settings },
    ...(unread.length ? { unreadSettings: unread.join(" ") } : {}),
    defaultBuild:
      target === ESM_SH_DEFAULT_BUILD_TARGET && !externalAll && !encoded && !development,
  };
}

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
const ESM_SH_BUILD_TARGETS: readonly string[] = [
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
function buildEsmShPackageUrl(specifier: string, build: CdnBuildOptions): URL {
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
function toEsmShPublishedFileUrl(url: URL): URL {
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
function readEsmShBuiltPackageUrl(url: URL): BuiltPackageUrl | undefined {
  // A file that was requested as published is no build, whoever names it.
  if (url.searchParams.has("raw")) return undefined;
  const [, name, version, subpath = ""] = ESM_SH_PACKAGE.exec(url.pathname) ?? [];
  if (!name || !version) return readUnversionedEsmShPackageUrl(url);
  // A build output path belongs to the package URL that re-exported it, which was planned already.
  if (ESM_SH_BUILD_OUTPUT.test(subpath)) return undefined;
  return { name, requested: decodeURIComponent(version), subpath };
}

/** Reads the package of any esm.sh module URL: a package URL, a build output path, or a published file. */
function readEsmShModulePackage(url: URL): ModuleUrlPackage | undefined {
  const [, name, version] = ESM_SH_PACKAGE.exec(url.pathname) ?? [];
  return name && version ? { name, version: decodeURIComponent(version) } : undefined;
}

/** esm.sh builds every package import. Its package URL re-exports versioned build paths. */
export const esmShProvider: CdnProvider = {
  name: "esm",
  label: "esm.sh",
  hosts: ["esm.sh"],
  buildTargets: ESM_SH_BUILD_TARGETS,

  // A build accepts conditions, so it can match a browser build with custom conditions. It is
  // made for browsers: for Node, some builds export nothing (vue@3.5.13), and a package whose
  // entry is JSON has no build at all.
  selectAutoMode: (_request, esbuildOptions) =>
    esbuildOptions.platform === "node" ? "published" : "cdn-build",
  // A build is an ES module, so require() of it gives a namespace with the CommonJS value under
  // `default`. esm.sh serves a stylesheet or other asset as it is.
  buildsImport: ({ kind }) => !isCommonJsImport(kind),
  buildPackageUrl: buildEsmShPackageUrl,
  toPublishedFileUrl: toEsmShPublishedFileUrl,

  isBuiltModuleUrl: (url) => !url.searchParams.has("raw"),
  readBuiltPackageUrl: readEsmShBuiltPackageUrl,
  readModulePackage: readEsmShModulePackage,
  readBuildFileVariant: readEsmShBuildFileVariant,
  readBuildFailure: readEsmShBuildFailure,
};
