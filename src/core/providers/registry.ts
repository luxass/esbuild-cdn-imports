import type { CdnName } from "#core/options";
import type { CdnProvider } from "#core/providers/cdn";
import { esmShProvider } from "#core/providers/esm-sh";
import { jsdelivrProvider } from "#core/providers/jsdelivr";
import { unpkgProvider } from "#core/providers/unpkg";

/** The provider for each value of the `cdn` option. */
export const cdnProviders: Record<CdnName, CdnProvider> = {
  esm: esmShProvider,
  jsdelivr: jsdelivrProvider,
  unpkg: unpkgProvider,
};

/** Finds the provider that serves a URL, whatever the `cdn` option is; an import by URL can name any CDN. */
export function findCdnProviderByUrl(url: URL): CdnProvider | undefined {
  return Object.values(cdnProviders).find((provider) => provider.hosts.includes(url.hostname));
}
