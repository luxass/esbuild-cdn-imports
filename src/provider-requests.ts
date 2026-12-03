import type { ESMOptions, UnpkgESMOptions, UnpkgOptions } from "cdn-resolve";
import { buildESMUrl, buildUnpkgUrl } from "cdn-resolve";

type TransformOptions = { raw?: false };

type EsmTransformOptions = TransformOptions &
  Pick<ESMOptions, "alias" | "bundle" | "deps" | "dev" | "external"> & {
    esbuild?: Pick<NonNullable<ESMOptions["esbuild"]>, "target" | "conditions">;
  };

type UnpkgTransformOptions = TransformOptions &
  Pick<UnpkgESMOptions, "alias" | "deps" | "dev" | "external" | "target">;

type RawOptions<Options> = { raw: true } & { [Key in Exclude<keyof Options, "raw">]?: never };

type EsmRequest = { cdn: "esm" } & (EsmTransformOptions | RawOptions<EsmTransformOptions>);

type UnpkgRequest = { cdn: "unpkg" } & Pick<UnpkgOptions, "conditions"> & {
    esm?: boolean | UnpkgTransformOptions | RawOptions<UnpkgTransformOptions>;
  };

/** Optional CDN-side settings for npm requests; jsDelivr uses `useJsdelivrEsm` instead. */
export type CdnRequestOptions = EsmRequest | UnpkgRequest;

function checkRawOptions(request: { raw?: boolean }, keys: string[]) {
  if (request.raw !== true) return;
  const invalid = Object.entries(request).find(
    ([key, value]) => keys.includes(key) && value !== undefined,
  );
  if (invalid) throw new Error(`CDN raw mode cannot be combined with ${invalid[0]}`);
}

/** Builds a provider request without applying npm settings to HTTP or relative imports. */
export function buildProviderRequest(specifier: string, request: CdnRequestOptions) {
  let raw: boolean;
  let url: URL | undefined;
  switch (request.cdn) {
    case "esm": {
      checkRawOptions(request, ["alias", "bundle", "deps", "dev", "external", "esbuild"]);
      raw = request.raw === true;
      url = buildESMUrl(specifier, {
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
      break;
    }
    case "unpkg": {
      let esm: UnpkgOptions["esm"] = request.esm;
      raw = !esm;
      if (typeof esm === "object" && esm !== null) {
        checkRawOptions(esm, ["alias", "deps", "dev", "external", "target"]);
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
      url = buildUnpkgUrl(specifier, { conditions: request.conditions, esm });
      break;
    }
    default:
      throw new Error("Unsupported CDN request options");
  }
  if (!url) throw new Error(`Could not build a CDN URL for ${specifier}`);
  return { url, raw };
}
