import type { PartialMessage } from "esbuild";

import type { ConfiguredPackageSettings } from "./package-request-plan";
import type {
  CdnBuildOptions,
  Options,
  PackageResolveOverride,
  PackageResolveRequest,
} from "./plugin-options";
import { validatePackageResolveOverride } from "./plugin-options-validation";

/** The function of the `resolvePackage` option. */
export type PackageResolveHook = NonNullable<Options["resolvePackage"]>;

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
  return error instanceof Error ? error.message : String(error);
}

/**
 * Calls the `resolvePackage` hook for one package request and checks what it returned. The
 * answer is never cached: each request asks again. A hook that throws or rejects, and a return
 * value that the options would not accept, become a build error on the import. `settings` are
 * the settings of the package before the hook; the hook gets a copy, so that a hook that
 * changes its request cannot change the plugin's options.
 */
export async function askPackageResolveHook(
  hook: PackageResolveHook,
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
