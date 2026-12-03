import type { EsmShRequestOptions } from "./esm-sh/esm-sh-request-options";
import type { UnpkgRequestOptions } from "./unpkg/unpkg-request-options";

/** Optional CDN-side settings for npm requests; jsDelivr uses `useJsdelivrEsm` instead. */
export type CdnRequestOptions = EsmShRequestOptions | UnpkgRequestOptions;
