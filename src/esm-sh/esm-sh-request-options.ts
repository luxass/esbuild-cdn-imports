import type { ESMOptions } from "cdn-resolve";
import { buildESMUrl } from "cdn-resolve";

import type { BuiltRequestOptions, RawRequestOptions } from "../raw-request-options";
import { checkRawRequestOptions } from "../raw-request-options";

type EsmShBuildOptions = BuiltRequestOptions &
  Pick<ESMOptions, "alias" | "bundle" | "deps" | "dev" | "external"> & {
    esbuild?: Pick<NonNullable<ESMOptions["esbuild"]>, "target" | "conditions">;
  };

/** The `cdnOptions` for esm.sh: build settings, or `raw` for published files. */
export type EsmShRequestOptions = { cdn: "esm" } & (
  | EsmShBuildOptions
  | RawRequestOptions<EsmShBuildOptions>
);

/** Builds the esm.sh URL of a package request; `raw` tells whether it serves a published file. */
export function buildEsmShRequest(
  specifier: string,
  request: EsmShRequestOptions,
): { url: URL; raw: boolean } {
  checkRawRequestOptions(request, ["alias", "bundle", "deps", "dev", "external", "esbuild"]);
  const url = buildESMUrl(specifier, {
    raw: request.raw,
    alias: request.alias,
    bundle: request.bundle,
    deps: request.deps,
    dev: request.dev,
    external: request.external,
    esbuild: request.esbuild && {
      target: request.esbuild.target,
      conditions: request.esbuild.conditions,
    },
  });
  if (!url) throw new Error(`Could not build a CDN URL for ${specifier}`);
  return { url, raw: request.raw === true };
}
