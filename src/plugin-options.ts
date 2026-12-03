import type { SupportedCDNS } from "cdn-resolve";
import type { Loader, OnResolveArgs, PluginBuild } from "esbuild";

import type { CdnRequestOptions } from "./cdn-request-options";

export interface Options {
  /**
   * The CDN to use for resolving imports.
   * @default "esm"
   */
  cdn?: SupportedCDNS;

  /**
   * Optional provider-side settings for npm requests. Does not change explicit URL imports.
   * When omitted, the plugin resolves package entries as usual.
   */
  cdnOptions?: CdnRequestOptions;

  /**
   * Exclude certain packages from being resolved by the CDN.
   */
  exclude?: string[];

  /**
   * Versions to use for certain packages.
   */
  versions?: Record<string, string>;

  /**
   * The loader to use for files, that doesn't have a known file extension.
   * When unset, the response content type selects `json` or `css`, and anything else is `js`.
   * @default js
   */
  defaultLoader?: Loader;

  /**
   * A callback that is called when a relative import is encountered.
   * @param {OnResolveArgs} args The arguments passed to the `onResolve` callback.
   * @param {PluginBuild} build The `PluginBuild` instance.
   * @returns {ReturnType<Parameters<PluginBuild["onResolve"]>[1]>} The result of the `onResolve` callback.
   */
  relativeImportsHandler?: (
    args: OnResolveArgs,
    build: PluginBuild,
  ) => ReturnType<Parameters<PluginBuild["onResolve"]>[1]>;

  /**
   * Use jsdelivr ESM for resolving imports.
   * @default true
   */
  useJsdelivrEsm?: boolean;

  /**
   * Enable debug logging
   * @default false
   */
  debug?: boolean;
}

/** Plugin options after defaults are applied; `cdn` matches `cdnOptions.cdn` when both exist. */
export type ResolvedCdnImportsOptions = ReturnType<typeof resolveCdnImportsOptions>;

/** Applies option defaults and throws when `cdnOptions` names a different CDN than `cdn`. */
export function resolveCdnImportsOptions(options?: Options) {
  const cdn = options?.cdn ?? options?.cdnOptions?.cdn ?? "esm";
  if (options?.cdnOptions && options.cdnOptions.cdn !== cdn) {
    throw new Error(`CDN request options for ${options.cdnOptions.cdn} do not match ${cdn}`);
  }
  return {
    cdn,
    cdnOptions: options?.cdnOptions,
    exclude: options?.exclude || [],
    // No prototype, so that a package named "constructor" does not read Object.prototype.
    versions: Object.assign(Object.create(null) as Record<string, string>, options?.versions),
    // Left unset unless the user chose one, so that the content type can decide instead.
    defaultLoader: options?.defaultLoader,
    relativeImportsHandler: options?.relativeImportsHandler,
    useJsdelivrEsm: options?.useJsdelivrEsm == null ? true : options.useJsdelivrEsm,
    debug: options?.debug || false,
  };
}
