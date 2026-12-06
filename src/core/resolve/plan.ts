import type {
  CdnBuildOptions,
  CdnName,
  PackageMode,
  PackageSettings,
  Options,
  PackageResolveOverride,
  PackageResolveRequest,
} from "#core/options";
import { isCommonJsImport } from "#core/packages/entries";
import type { CdnProvider, PackageRequest, ResolvedPackageMode } from "#core/providers/cdn";
import { cdnProviders } from "#core/providers/registry";
import { validatePackageResolveOverride } from "#core/validate";
import type { BuildOptions, PartialMessage } from "esbuild";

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
  /**
   * Whether the `auto` mode chose `mode`. Only then are published files the replacement for a
   * CDN build that fails: a `cdn-build` mode from the options or the hook is a firm choice.
   */
  modeChosenByAuto: boolean;
  /** The build settings of the package with esbuild's `platform` and `conditions` applied; only a CDN build uses them. */
  build: CdnBuildOptions;
}

// A package name comes from the source, so the match must take linear time. A pattern with two
// `*` as a regular expression, `^.*a.*b$`, takes quadratic time on a name that almost matches.
function matchesPackagePattern(pattern: string, packageName: string): boolean {
  const literals = pattern.split("*");
  const first = literals[0] ?? "";
  const last = literals.at(-1) ?? "";
  if (literals.length === 1) return pattern === packageName;
  if (packageName.length < first.length + last.length) return false;
  if (!packageName.startsWith(first) || !packageName.endsWith(last)) return false;
  // Each literal between two `*` matches at its first position after the one before it.
  const end = packageName.length - last.length;
  let position = first.length;
  for (const literal of literals.slice(1, -1)) {
    const found = packageName.indexOf(literal, position);
    if (found === -1 || found + literal.length > end) return false;
    position = found + literal.length;
  }
  return true;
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
function deriveCdnBuildDefaults(
  esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
): Pick<CdnBuildOptions, "target" | "conditions"> {
  return {
    target: esbuildOptions.platform === "node" ? "node" : undefined,
    conditions: esbuildOptions.conditions?.length ? esbuildOptions.conditions : undefined,
  };
}

/** The `cdn`, `mode`, and `build` that the options give one package: the global options with the package's `packages` entry applied. */
export interface ConfiguredPackageSettings {
  cdn: CdnName;
  /** As configured: `auto` is not yet resolved to a build or to published files. */
  mode: PackageMode;
  /** Without the defaults that esbuild's `platform` and `conditions` give a plan. */
  build: CdnBuildOptions;
}

/** Reads the settings that the options give a package, before the `resolvePackage` hook and before a plan resolves `auto`; `build` is a new object on each call. */
export function readConfiguredPackageSettings(
  settings: PackageRequestSettings,
  packageName: string,
): ConfiguredPackageSettings {
  const entry = findPackageSettings(settings.packages, packageName);
  return {
    cdn: entry?.cdn ?? settings.cdn,
    mode: entry?.mode ?? settings.mode,
    build: mergeCdnBuildOptions(settings.build, entry?.build),
  };
}

/**
 * Plans one package request from the package's own settings; the importer has no influence, so
 * one package has one module ID. `hookOverride` is what the `resolvePackage` hook returned for
 * this request: it wins over the settings, and only it can give one package two plans.
 */
export function planPackageRequest(
  settings: PackageRequestSettings,
  esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
  request: PackageRequest,
  hookOverride?: PackageSettings,
): PackageRequestPlan {
  const configured = readConfiguredPackageSettings(settings, request.name);
  const provider = cdnProviders[hookOverride?.cdn ?? configured.cdn];
  const requestedMode = hookOverride?.mode ?? configured.mode;

  let mode: ResolvedPackageMode;
  // A CDN cannot build every import, whatever the mode asks for: a build is an ES module, so no
  // CDN has one for require(), and jsDelivr has none for a stylesheet. A require() of a shared
  // package still uses a build: see `planCdnBuildThatImportGets`.
  if (requestedMode === "published" || !provider.buildsImport(request)) mode = "published";
  else if (requestedMode === "auto") mode = provider.selectAutoMode(request, esbuildOptions);
  else mode = "cdn-build";

  const build = mergeCdnBuildOptions(configured.build, hookOverride?.build);
  const derived = deriveCdnBuildDefaults(esbuildOptions);
  return {
    provider,
    mode,
    modeChosenByAuto: requestedMode === "auto",
    build: {
      ...build,
      target: build.target ?? derived.target,
      conditions: build.conditions ?? derived.conditions,
    },
  };
}

/**
 * Plans the `import` of the package and subpath that a `require()` names, and returns that plan
 * when it is a CDN build: the build that the app and every CDN build get for the package. A
 * `require()` of a shared package gets a CommonJS view of that build, so that the bundle holds
 * one instance. `undefined` for a request that is no `require()`, and where an `import` gets
 * published files too: with `mode: "published"`, in a Node build in `auto` mode, and for a path
 * that the CDN does not build. `hookOverride` applies as for the request itself.
 */
export function planCdnBuildThatImportGets(
  settings: PackageRequestSettings,
  esbuildOptions: Pick<BuildOptions, "platform" | "conditions">,
  request: PackageRequest,
  hookOverride?: PackageSettings,
): PackageRequestPlan | undefined {
  if (!isCommonJsImport(request.kind)) return undefined;
  const importPlan = planPackageRequest(
    settings,
    esbuildOptions,
    { ...request, kind: "import-statement" },
    hookOverride,
  );
  return importPlan.mode === "cdn-build" ? importPlan : undefined;
}

/** What the `resolvePackage` hook decided for one request: its override, `undefined` when it returned nothing, or the build error of a hook that failed. */
export type PackageResolveHookAnswer =
  | { override: PackageResolveOverride | undefined }
  | { errors: PartialMessage[] };

function copyCdnBuildOptions(build: CdnBuildOptions): CdnBuildOptions {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(build)) {
    // A key that is present but undefined sets nothing.
    if (value === undefined) continue;
    if (Array.isArray(value)) copy[key] = [...(value as unknown[])];
    else copy[key] = typeof value === "object" && value !== null ? { ...value } : value;
  }
  return copy;
}

function describeHookFailure(error: unknown): string {
  if (error instanceof Error) return error.message;
  // A hook can throw a value with no text, such as Object.create(null), and String() of it throws.
  try {
    return String(error);
  } catch {
    return "a value that has no text";
  }
}

/**
 * Calls the `resolvePackage` hook for one package request and checks what it returned. The
 * answer is never cached: each request asks again. A hook that throws or rejects, and a return
 * value that the options would not accept, become a build error on the import. `settings` are
 * the settings of the package before the hook; the hook gets a copy, so that a hook that
 * changes its request cannot change the plugin's options.
 */
export async function askPackageResolveHook(
  hook: NonNullable<Options["resolvePackage"]>,
  request: Omit<PackageResolveRequest, "settings">,
  settings: ConfiguredPackageSettings,
): Promise<PackageResolveHookAnswer> {
  const requested = `${request.name}@${request.version}${request.subpath}`;
  let returned: unknown;
  try {
    returned = await hook({
      ...request,
      settings: { ...settings, build: copyCdnBuildOptions(settings.build) },
    });
  } catch (error) {
    return {
      errors: [
        {
          text: `The "resolvePackage" hook threw an error for ${requested}: ${describeHookFailure(error)}`,
          // esbuild hands this to the caller of the build, with the stack of the hook.
          detail: error,
        },
      ],
    };
  }
  // esbuild's own callbacks take `null` for "no result" too.
  if (returned === undefined || returned === null) return { override: undefined };
  try {
    return { override: validatePackageResolveOverride(returned, settings) };
  } catch (error) {
    return {
      errors: [
        {
          text: `The "resolvePackage" hook returned an invalid value for ${requested}: ${describeHookFailure(error)}`,
        },
      ],
    };
  }
}
