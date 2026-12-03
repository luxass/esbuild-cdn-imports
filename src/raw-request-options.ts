/** Marks a provider request as built by the provider; the default. */
export type BuiltRequestOptions = { raw?: false };

/** Marks a provider request as raw: published files, and no build option beside it. */
export type RawRequestOptions<Options> = { raw: true } & {
  [Key in Exclude<keyof Options, "raw">]?: never;
};

/** Rejects a raw request that also sets a build option, which a JavaScript caller can still write. */
export function checkRawRequestOptions(request: { raw?: boolean }, keys: string[]): void {
  if (request.raw !== true) return;
  const invalid = Object.entries(request).find(
    ([key, value]) => keys.includes(key) && value !== undefined,
  );
  if (invalid) throw new Error(`CDN raw mode cannot be combined with ${invalid[0]}`);
}
