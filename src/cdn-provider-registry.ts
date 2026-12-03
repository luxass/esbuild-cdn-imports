import type { SupportedCDNS } from "cdn-resolve";

import type { CdnProvider } from "./cdn-provider";
import { esmShProvider } from "./esm-sh/esm-sh-provider";
import { jsdelivrProvider } from "./jsdelivr/jsdelivr-provider";
import { unpkgProvider } from "./unpkg/unpkg-provider";

/** The provider for each value of the `cdn` option. */
export const cdnProviders: Record<SupportedCDNS, CdnProvider> = {
  esm: esmShProvider,
  jsdelivr: jsdelivrProvider,
  unpkg: unpkgProvider,
};

/** Finds the provider that serves a URL, whatever the `cdn` option is; an import by URL can name any CDN. */
export function findCdnProviderByUrl(url: URL): CdnProvider | undefined {
  return Object.values(cdnProviders).find((provider) => provider.hosts.includes(url.hostname));
}
