import type { OnResolveResult } from "esbuild";

/** The warnings and errors that one resolve step adds to esbuild's resolve result. */
export type PackageResolveMessages = Pick<OnResolveResult, "warnings" | "errors">;

/** Adds the warnings and errors of resolve steps to a resolve result; a result without messages stays as it is. */
export function addPackageResolveMessages(
  result: OnResolveResult,
  ...messages: Array<PackageResolveMessages | undefined>
): OnResolveResult {
  const warnings = [...(result.warnings ?? []), ...messages.flatMap((it) => it?.warnings ?? [])];
  const errors = [...(result.errors ?? []), ...messages.flatMap((it) => it?.errors ?? [])];
  return {
    ...result,
    ...(warnings.length ? { warnings } : {}),
    ...(errors.length ? { errors } : {}),
  };
}

/** Reports whether resolve steps gave an error, after which the build fails and the package need not be requested. */
export function hasPackageResolveErrors(
  ...messages: Array<PackageResolveMessages | undefined>
): boolean {
  return messages.some((it) => (it?.errors?.length ?? 0) > 0);
}
