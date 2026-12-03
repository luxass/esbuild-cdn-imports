import type { CdnProvider } from "../cdn-provider";
import { resolveProviderSelectedFile } from "../provider-selected-file-resolver";
import { buildUnpkgRequest } from "./unpkg-request-options";

/** unpkg.com serves published files. esm.unpkg.com builds a package when `cdnOptions.esm` asks for it. */
export const unpkgProvider: CdnProvider = {
  name: "unpkg",
  hosts: ["unpkg.com", "esm.unpkg.com"],
  buildsNameExactVersions: false,

  async resolveProviderPackage(context, parsed) {
    const { cdnOptions } = context.resolvedOptions;
    // Without request options the plugin selects the published file itself.
    if (cdnOptions?.cdn !== "unpkg") return undefined;
    const buildRequest = (version: string) =>
      buildUnpkgRequest(`${parsed.name}@${version}${parsed.path ?? ""}`, cdnOptions);
    const requested = buildRequest(parsed.version);
    if (requested.raw) {
      return resolveProviderSelectedFile(context, parsed, (version) => buildRequest(version).url);
    }
    return { path: requested.url.href, namespace: "cdn-imports" };
  },

  isBuiltModuleUrl: (url) => url.hostname === "esm.unpkg.com" && !url.searchParams.has("raw"),
  readBuiltPackageUrl: () => undefined,
};
