import type { BuildOptions } from "esbuild";

import type { CdnProvider, PackageRequest, ResolvedPackageMode } from "./cdn-provider";
import { cdnProviders } from "./cdn-provider-registry";
import type { CdnBuildOptions, CdnName, PackageMode, PackageSettings } from "./plugin-options";

/** The global `cdn`, `mode`, and `build` options and the `packages` overrides that a plan is made from. */
export interface PackageRequestSettings {
  cdn: CdnName;
  mode: PackageMode;
  build: CdnBuildOptions;
  packages: Record<string, PackageSettings>;
}

/** How one package is requested, whoever imports it: from which CDN, as a build or as published files. */
export interface PackageRequestPlan {
  provider: CdnProvider;
  mode: ResolvedPackageMode;
  /** The build settings of the package with esbuild's `platform` and `conditions` applied; only a CDN build uses them. */
  build: CdnBuildOptions;
}

function matchesPackagePattern(pattern: string, packageName: string): boolean {
  const literals = pattern.split("*").map((part) => part.replace(/[\\^$.+?()[\]{}|]/gu, "\\$&"));
  return new RegExp(`^${literals.join(".*")}$`, "u").test(packageName);
}

/** Finds the one `packages` entry for a package: its exact name, or else the longest pattern that matches; the first of equal length. */
export function findPackageSettings(
  packages: Record<string, PackageSettings>,
  packageName: string,
): PackageSettings | undefined {
  if (Object.hasOwn(packages, packageName)) return packages[packageName];
  let longest: string | undefined;
  for (const key of Object.keys(packages)) {
    if (!key.includes("*") || !matchesPackagePattern(key, packageName)) continue;
    if (longest === undefined || key.length > longest.length) longest = key;
  }
  return longest === undefined ? undefined : packages[longest];
}

function mergeCdnBuildOptions(
  base: CdnBuildOptions,
  override: CdnBuildOptions | undefined,
): CdnBuildOptions {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    // A key that is present but undefined leaves the global value in place.
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Derives build settings from esbuild's own options: a Node target for a Node build, and its custom conditions. */
export function deriveCdnBuildDefaults(
  esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
): Pick<CdnBuildOptions, "target" | "conditions"> {
  return {
    target: esbuildOptions.platform === "node" ? "node" : undefined,
    conditions: esbuildOptions.conditions?.length ? esbuildOptions.conditions : undefined,
  };
}

/** Plans one package request from the package's own settings; the importer has no influence, so one package has one module ID. */
export function planPackageRequest(
  settings: PackageRequestSettings,
  esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
  request: PackageRequest,
): PackageRequestPlan {
  const override = findPackageSettings(settings.packages, request.name);
  const provider = cdnProviders[override?.cdn ?? settings.cdn];
  const requestedMode = override?.mode ?? settings.mode;

  let mode: ResolvedPackageMode;
  // A CDN cannot build every import, whatever the mode asks for: a build is an ES module, so no
  // CDN has one for require(), and jsDelivr has none for a stylesheet.
  if (requestedMode === "published" || !provider.buildsImport(request)) mode = "published";
  else if (requestedMode === "auto") mode = provider.selectAutoMode(request, esbuildOptions);
  else mode = "cdn-build";

  const build = mergeCdnBuildOptions(settings.build, override?.build);
  const derived = deriveCdnBuildDefaults(esbuildOptions);
  return {
    provider,
    mode,
    build: {
      ...build,
      target: build.target ?? derived.target,
      conditions: build.conditions ?? derived.conditions,
    },
  };
}
