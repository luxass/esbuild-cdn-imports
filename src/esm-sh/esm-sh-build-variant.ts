import { Buffer } from "node:buffer";

import type { CdnBuildFileVariant } from "../cdn-provider";
import type { CdnBuildOptions } from "../plugin-options";

// A build file: /react@19.1.0/es2022/react.mjs. A leading "*" marks a build that leaves every
// dependency external. "X-<base64url>" holds the settings of the build. The file of a
// development build ends in ".development.mjs".
const ESM_SH_BUILD_FILE =
  /^\/(\*)?((?:@[^/@]+\/)?[^/@*]+)@([^/]+)\/(?:X-([\w-]+)\/)?(es\d{4}|esnext|deno|denonext|node)\/(.+?)(\.development)?\.mjs$/u;

// The target that esm.sh's own builds name for their dependencies in a browser build.
const ESM_SH_DEFAULT_TARGET = "es2022";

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
export function readEsmShBuildFileVariant(url: URL): CdnBuildFileVariant | undefined {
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
    defaultBuild: target === ESM_SH_DEFAULT_TARGET && !externalAll && !encoded && !development,
  };
}
