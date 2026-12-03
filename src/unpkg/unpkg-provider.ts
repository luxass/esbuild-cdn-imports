import type { CdnProvider } from "../cdn-provider";
import { isExternalImport, URL_RE } from "../import-specifier";
import { resolveProviderBuildVersion } from "../provider-build-version";
import { resolveProviderSelectedFile } from "../provider-selected-file-resolver";
import { readUnpkgEsmPackageUrl, UNPKG_ESM_HOST } from "./unpkg-esm-package-url";
import { buildUnpkgRequest } from "./unpkg-request-options";

// The package of esm.unpkg.com's substitutes for Node builtins, such as /@jspm/core@2.1.0/nodelibs/process.
const UNPKG_ESM_NODE_SUBSTITUTES = "@jspm/core";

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
    const { resolvedOptions, build } = context;
    const { cdnOptions } = resolvedOptions;
    // A build names another package by absolute URL. Any other path is a file of the build.
    const named = URL_RE.test(specifier) ? readUnpkgEsmPackageUrl(url) : undefined;
    if (!named || cdnOptions?.cdn !== "unpkg" || !cdnOptions.esm) return url;
    const esm = cdnOptions.esm === true ? {} : cdnOptions.esm;
    // Builds name the substitutes for Node builtins without any option.
    if (esm.raw === true || named.name === UNPKG_ESM_NODE_SUBSTITUTES) return url;

    // esm.unpkg.com caches a build by its path and ignores the options of later requests. A
    // cached build can import a package by URL although `external` lists it, at another
    // version than `deps` names, and without the query of this request. The plugin requests
    // the package the way a build made with these options names it.
    const bareSpecifier = named.name + named.subpath;
    const listedExternal =
      esm.external === true || (Array.isArray(esm.external) && esm.external.includes(named.name));
    if (listedExternal && isExternalImport(bareSpecifier, build.initialOptions.external ?? [])) {
      return { externalSpecifier: bareSpecifier };
    }
    const dependency = esm.deps?.find((entry) => entry.startsWith(`${named.name}@`));
    const version = dependency?.slice(named.name.length + 1) ?? named.requested;
    return buildUnpkgRequest(`${named.name}@${version}${named.subpath}`, cdnOptions).url;
  },
};
