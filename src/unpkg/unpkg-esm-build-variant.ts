import type { CdnBuildFileVariant } from "../cdn-provider";
import type { CdnBuildOptions } from "../plugin-options";
import { UNPKG_ESM_HOST } from "./unpkg-esm-package-url";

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
export function readUnpkgEsmBuildFileVariant(url: URL): CdnBuildFileVariant | undefined {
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
