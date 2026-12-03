import type { UnpkgESMOptions, UnpkgOptions } from "cdn-resolve";
import { buildUnpkgUrl } from "cdn-resolve";

import type { BuiltRequestOptions, RawRequestOptions } from "../raw-request-options";
import { checkRawRequestOptions } from "../raw-request-options";

type UnpkgEsmBuildOptions = BuiltRequestOptions &
  Pick<UnpkgESMOptions, "alias" | "deps" | "dev" | "external" | "target">;

/** The `cdnOptions` for UNPKG: export conditions, and `esm` to request a build from esm.unpkg.com. */
export type UnpkgRequestOptions = { cdn: "unpkg" } & Pick<UnpkgOptions, "conditions"> & {
    esm?: boolean | UnpkgEsmBuildOptions | RawRequestOptions<UnpkgEsmBuildOptions>;
  };

/** Builds the unpkg.com or esm.unpkg.com URL of a package request; `raw` tells whether it serves a published file. */
export function buildUnpkgRequest(
  specifier: string,
  request: UnpkgRequestOptions,
): { url: URL; raw: boolean } {
  let esm: UnpkgOptions["esm"] = request.esm;
  let raw = !esm;
  if (typeof esm === "object" && esm !== null) {
    checkRawRequestOptions(esm, ["alias", "deps", "dev", "external", "target"]);
    raw = esm.raw === true;
    esm = {
      raw: esm.raw,
      alias: esm.alias,
      deps: esm.deps,
      dev: esm.dev,
      external: esm.external,
      target: esm.target,
    };
  }
  if (esm && typeof esm === "object" && esm.raw === true && request.conditions?.length) {
    throw new Error("esm.unpkg.com raw mode cannot be combined with conditions");
  }
  const url = buildUnpkgUrl(specifier, { conditions: request.conditions, esm });
  if (!url) throw new Error(`Could not build a CDN URL for ${specifier}`);
  return { url, raw };
}
