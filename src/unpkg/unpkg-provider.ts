import type { CdnProvider } from "../cdn-provider";
import { URL_RE } from "../import-specifier";
import { resolveProviderBuildVersion } from "../provider-build-version";
import { resolveProviderSelectedFile } from "../provider-selected-file-resolver";
import { readUnpkgEsmPackageUrl, UNPKG_ESM_HOST } from "./unpkg-esm-package-url";
import { buildUnpkgRequest } from "./unpkg-request-options";

/** unpkg.com serves published files. esm.unpkg.com builds a package when `cdnOptions.esm` asks for it. */
export const unpkgProvider: CdnProvider = {
  name: "unpkg",
  hosts: ["unpkg.com", UNPKG_ESM_HOST],
  // A build imports https://esm.unpkg.com/preact@10.26.9, never a tag or range.
  buildsNameExactVersions: true,

  async resolveProviderPackage(context, parsed) {
    const { cdnOptions } = context.resolvedOptions;
    // Without request options the plugin selects the published file itself.
    if (cdnOptions?.cdn !== "unpkg") return undefined;
    const buildRequest = (version: string) =>
      buildUnpkgRequest(`${parsed.name}@${version}${parsed.path ?? ""}`, cdnOptions);
    if (buildRequest(parsed.version).raw) {
      return resolveProviderSelectedFile(context, parsed, (version) => buildRequest(version).url);
    }
    // The build's URL is the module ID, because esm.unpkg.com builds import each other by it.
    const { version, warnings } = await resolveProviderBuildVersion(context, "UNPKG", parsed);
    return { path: buildRequest(version).url.href, namespace: "cdn-imports", warnings };
  },

  isBuiltModuleUrl: (url) => url.hostname === UNPKG_ESM_HOST && !url.searchParams.has("raw"),
  readBuiltPackageUrl: readUnpkgEsmPackageUrl,

  canonicalizeBuiltPackageUrl(context, url, specifier) {
    const { cdnOptions } = context.resolvedOptions;
    // A build names another package by absolute URL. Any other path is a file of the build.
    const named = URL_RE.test(specifier) ? readUnpkgEsmPackageUrl(url) : undefined;
    if (!named || cdnOptions?.cdn !== "unpkg") return url;
    // A build keeps `deps` in the URLs it emits but drops `target`, `dev`, and `conditions`.
    // The app's own import has them, so both must be requested in the same way.
    const request = buildUnpkgRequest(
      `${named.name}@${named.requested}${named.subpath}`,
      cdnOptions,
    );
    return request.raw ? url : request.url;
  },
};
