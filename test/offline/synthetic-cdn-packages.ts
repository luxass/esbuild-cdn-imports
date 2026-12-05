import type { Options } from "../../src/index";
import type { Route } from "./cdn-http";
import { cdnBody, cdnBytes, cdnManifest } from "./cdn-http";

/** The two ways to request a package; a browser build with this `mode` option gets it on every CDN. */
export type SyntheticPackageMode = "cdn-build" | "published";

/** How one CDN writes the URLs of a synthetic package, where `id` is `name@version` plus an optional subpath. */
export interface SyntheticCdn {
  /** The CDN's name as the plugin's warnings write it. */
  label: "esm.sh" | "jsDelivr" | "UNPKG";
  options: Options;
  /** The host that serves `package.json` and published files. */
  base: string;
  /** The module ID of the CDN's build of `id` in a browser build. */
  buildUrl: (id: string) => string;
  /** The specifier by which a build of this CDN imports the package `id`. */
  buildImport: (id: string) => string;
  /** The module ID of the published file at `path`, such as `dep@1.4.0/index.js`. */
  fileUrl: (path: string) => string;
}

/** The three CDNs, with the URL shapes that their real builds use. */
export const syntheticCdns: SyntheticCdn[] = [
  {
    label: "esm.sh",
    options: { cdn: "esm" },
    base: "https://esm.sh",
    buildUrl: (id) => new URL(`https://esm.sh/${id}?target=es2022`).href,
    buildImport: (id) => `/${id}?target=es2022`,
    fileUrl: (path) => `https://esm.sh/${path}?raw=true`,
  },
  {
    label: "jsDelivr",
    options: { cdn: "jsdelivr" },
    base: "https://cdn.jsdelivr.net/npm",
    buildUrl: (id) => new URL(`https://cdn.jsdelivr.net/npm/${id}/+esm`).href,
    buildImport: (id) => `/npm/${id}/+esm`,
    fileUrl: (path) => `https://cdn.jsdelivr.net/npm/${path}`,
  },
  {
    label: "UNPKG",
    options: { cdn: "unpkg" },
    base: "https://unpkg.com",
    buildUrl: (id) => new URL(`https://esm.unpkg.com/${id}`).href,
    buildImport: (id) => `https://esm.unpkg.com/${id}`,
    fileUrl: (path) => `https://unpkg.com/${path}`,
  },
];

/** Each CDN in each mode: the matrix that the version rule must hold on. */
export const syntheticCdnModes = syntheticCdns.flatMap((cdn) =>
  (["cdn-build", "published"] as const).map((mode) => ({ cdn, mode, name: cdn.label })),
);

function splitPackageId(id: string): { name: string; version: string } {
  const versionStart = id.lastIndexOf("@");
  return { name: id.slice(0, versionStart), version: id.slice(versionStart + 1) };
}

/** The manifest route for `name@requested`, which reports `version`. `new URL` encodes a range as the plugin's request does. */
export function syntheticManifest(
  cdn: SyntheticCdn,
  name: string,
  requested: string,
  version: string | undefined,
  fields: Record<string, unknown> = {},
): Route {
  return cdnManifest(new URL(`${cdn.base}/${name}@${requested}/package.json`).href, {
    name,
    ...(version === undefined ? {} : { version }),
    main: "./index.js",
    ...fields,
  });
}

/**
 * The `package.json` of the package `id`, whose build names a dependency by URL. The plugin
 * reads it only when that URL would bring a second major version of the dependency into the
 * bundle: the range that `fields` declares may accept the version that the bundle has.
 */
export function syntheticImporterManifest(
  cdn: SyntheticCdn,
  id: string,
  fields: Record<string, unknown>,
): Route {
  const { name, version } = splitPackageId(id);
  return syntheticManifest(cdn, name, version, version, fields);
}

/** The module ID of the entry of `name@version` in a mode: the build URL, or the published `index.js`. */
export function syntheticModuleId(cdn: SyntheticCdn, mode: SyntheticPackageMode, id: string) {
  return mode === "cdn-build" ? cdn.buildUrl(id) : cdn.fileUrl(`${id}/index.js`);
}

/**
 * The routes of the entry of `name@version` in a mode. A build is one module. Published files
 * are `index.js` and the manifest of the exact version; pass `manifest: false` when the answer
 * to a tag or range has already given the plugin that manifest.
 */
export function syntheticPackage(
  cdn: SyntheticCdn,
  mode: SyntheticPackageMode,
  id: string,
  body: string,
  { manifest = true, fields = {} }: { manifest?: boolean; fields?: Record<string, unknown> } = {},
): Route[] {
  const module = cdnBody(syntheticModuleId(cdn, mode, id), body);
  if (mode === "cdn-build" || !manifest) return [module];
  const { name, version } = splitPackageId(id);
  return [syntheticManifest(cdn, name, version, version, fields), module];
}

/**
 * The routes of a library that imports one dependency as `requested`. A build names the
 * dependency by URL. A published file imports it by name, and its manifest declares `requested`;
 * `declared: false` leaves it out, so that the import means `latest`.
 */
export function syntheticLibrary(
  cdn: SyntheticCdn,
  mode: SyntheticPackageMode,
  id: string,
  dependency: { name: string; requested: string; declared?: boolean; peer?: boolean },
  body: (dependencySpecifier: string) => string,
): Route[] {
  if (mode === "cdn-build") {
    const specifier = cdn.buildImport(`${dependency.name}@${dependency.requested}`);
    return syntheticPackage(cdn, mode, id, body(specifier));
  }
  const field = dependency.peer ? "peerDependencies" : "dependencies";
  const fields =
    dependency.declared === false ? {} : { [field]: { [dependency.name]: dependency.requested } };
  return syntheticPackage(cdn, mode, id, body(dependency.name), { fields });
}

export const [esmSh, jsdelivr, unpkg] = syntheticCdns as [SyntheticCdn, SyntheticCdn, SyntheticCdn];

/** Each CDN with published files: the mode in which esbuild itself reads every file of a package. */
export const publishedCdns = syntheticCdns.map((cdn) => ({ name: cdn.label, cdn }));

/** The plugin options that request every package of a CDN in one mode. */
export function modeOptions(cdn: SyntheticCdn, mode: SyntheticPackageMode): Options {
  return { ...cdn.options, mode };
}

/** The manifest route of the exact version `id`, which is `name@version`. */
export function publishedManifest(
  cdn: SyntheticCdn,
  id: string,
  fields: Record<string, unknown> = { main: "./index.js" },
): Route {
  return cdnManifest(`${cdn.base}/${id}/package.json`, { ...splitPackageId(id), ...fields });
}

/** The routes of published files of `id`, without the manifest. A string is text; bytes are served with no content type. */
export function publishedFiles(
  cdn: SyntheticCdn,
  id: string,
  files: Record<string, string | Uint8Array>,
): Route[] {
  return Object.entries(files).map(([path, body]) => {
    const url = cdn.fileUrl(`${id}/${path}`);
    return typeof body === "string" ? cdnBody(url, body) : cdnBytes(url, body);
  });
}

/**
 * The routes of a package that is requested as published files by its exact version: one
 * manifest and one route for each file. `id` is `name@version`. The manifest has
 * `main: "./index.js"` unless `fields` replaces it.
 */
export function publishedPackage(
  cdn: SyntheticCdn,
  id: string,
  files: Record<string, string | Uint8Array>,
  fields?: Record<string, unknown>,
): Route[] {
  return [publishedManifest(cdn, id, fields), ...publishedFiles(cdn, id, files)];
}

export type ImportKind = "import" | "require";

/**
 * Routes of a package that is requested by the exact version its manifest reports: one manifest
 * GET and one GET per file. `id` is `name@version`. The manifest has `main: "./index.js"` unless
 * `fields` replaces it.
 */
export function packageRoutes(
  base: string,
  id: string,
  files: Record<string, string>,
  fields: Record<string, unknown> = { main: "./index.js" },
): Route[] {
  const versionStart = id.lastIndexOf("@");
  const manifest = { name: id.slice(0, versionStart), version: id.slice(versionStart + 1) };
  return [
    cdnManifest(`${base}/${id}/package.json`, { ...manifest, ...fields }),
    ...Object.entries(files).map(([path, body]) => cdnBody(`${base}/${id}/${path}`, body)),
  ];
}

/** Build entry that reads `actual` from a specifier. */
export function entrySource(kind: ImportKind, specifier: string): string {
  const quoted = JSON.stringify(specifier);
  return kind === "require"
    ? `export const actual = require(${quoted}).actual;`
    : `export { actual } from ${quoted};`;
}

/** CDN module that passes `actual` on from a specifier. */
export function forward(kind: ImportKind, specifier: string): string {
  const quoted = JSON.stringify(specifier);
  return kind === "require"
    ? `module.exports = require(${quoted});`
    : `export { actual } from ${quoted};`;
}

/** CDN module that defines `actual`, written for the loader that `path` selects. */
export function leaf(kind: ImportKind, value: unknown, path = ""): string {
  if (path.endsWith(".json")) return JSON.stringify({ actual: value });
  const json = JSON.stringify(value);
  return kind === "require" ? `exports.actual = ${json};` : `export const actual = ${json};`;
}

export const dependencyBody = (version: string) =>
  `export const version = ${JSON.stringify(version)};`;

export const importDefault = (specifier: string) =>
  `import value from ${JSON.stringify(specifier)}; export const actual = value;`;

export const published = (cdn: SyntheticCdn): Options => modeOptions(cdn, "published");
