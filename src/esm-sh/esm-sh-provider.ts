import { buildCdnPackageUrl } from "../cdn-package-url";
import type { CdnProvider } from "../cdn-provider";
import { resolveProviderSelectedFile } from "../provider-selected-file-resolver";
import { readEsmShBuiltPackageUrl } from "./esm-sh-package-url";
import { buildEsmShRequest } from "./esm-sh-request-options";

/** esm.sh builds every package import. Its package URL re-exports versioned build paths. */
export const esmShProvider: CdnProvider = {
  name: "esm",
  hosts: ["esm.sh"],
  // A package URL may name a range; esm.sh resolves it and answers with exact build paths.
  buildsNameExactVersions: false,

  async resolveProviderPackage(context, parsed) {
    const { cdnOptions } = context.resolvedOptions;
    const subpath = parsed.path ?? "";
    if (cdnOptions?.cdn === "esm") {
      const buildRequest = (version: string) =>
        buildEsmShRequest(`${parsed.name}@${version}${subpath}`, cdnOptions);
      const requested = buildRequest(parsed.version);
      if (requested.raw) {
        return resolveProviderSelectedFile(context, parsed, (version) => buildRequest(version).url);
      }
      return { path: requested.url.href, namespace: "cdn-imports" };
    }
    return {
      path: buildCdnPackageUrl("esm", `${parsed.name}@${parsed.version}${subpath}`),
      namespace: "cdn-imports",
    };
  },

  isBuiltModuleUrl: (url) => !url.searchParams.has("raw"),
  readBuiltPackageUrl: readEsmShBuiltPackageUrl,
};
