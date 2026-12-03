import { buildCdnPackageUrl } from "../cdn-package-url";
import type { CdnProvider } from "../cdn-provider";
import { isCommonJsImport } from "../package-entries";
import { isExactNpmVersion } from "../package-versions";
import { isPublishedAssetPath } from "../published-file-probe";
import { readJsdelivrBuildFailure } from "./jsdelivr-build-failure";
import {
  readJsdelivrBuiltPackageUrl,
  readJsdelivrRelativeImportBase,
  stripJsdelivrNpmPrefix,
} from "./jsdelivr-package-url";

/** jsDelivr serves published files, and builds an ES module of a package or file at `<path>/+esm`. */
export const jsdelivrProvider: CdnProvider = {
  name: "jsdelivr",
  hosts: ["cdn.jsdelivr.net"],
  // A build imports /npm/preact@10.26.9/+esm, never a tag or range.
  buildsNameExactVersions: true,

  async resolveProviderPackage(context, parsed, kind) {
    const { resolvedOptions, packageManifestStore } = context;
    // jsDelivr has no request options; `useJsdelivrEsm` is its only switch.
    if (resolvedOptions.cdnOptions) throw new Error("Unsupported CDN request options");
    if (!resolvedOptions.useJsdelivrEsm) return undefined;
    // jsDelivr only builds ES modules. A require(), a stylesheet import, and an asset such as
    // "pkg/style.css" load the published file.
    if (isCommonJsImport(kind) || kind === "import-rule" || kind === "url-token") return undefined;
    if (isPublishedAssetPath(parsed.path ?? "")) return undefined;

    // The build's URL is the module ID, because jsDelivr builds import each other by it.
    const version = await packageManifestStore.resolveExactVersion(parsed.name, parsed.version);
    return {
      path: buildCdnPackageUrl("jsdelivr", `${parsed.name}@${version}${parsed.path ?? ""}/+esm`),
      namespace: "cdn-imports",
      warnings: isExactNpmVersion(version)
        ? undefined
        : [
            {
              text: `Could not read the exact version of ${parsed.name}@${version} from jsDelivr. If another module imports ${parsed.name} by its exact version, the bundle will contain two copies. Pin it with the "versions" option.`,
            },
          ],
    };
  },

  isBuiltModuleUrl: (url) => url.pathname.endsWith("/+esm"),
  readBuiltPackageUrl: readJsdelivrBuiltPackageUrl,

  readBuildFailureWarning(responseUrl, contents) {
    const reason = readJsdelivrBuildFailure(responseUrl, contents);
    // The stub throws when the bundle runs, so a build that succeeds must still say so.
    return reason === undefined
      ? undefined
      : `jsDelivr could not build ${responseUrl.href} as an ES module: ${reason}. The bundle contains jsDelivr's error stub. Set "useJsdelivrEsm: false" or use another CDN for this package.`;
  },

  readRelativeImportBase: readJsdelivrRelativeImportBase,

  resolveSourcePath(path) {
    return path.startsWith("/npm/")
      ? buildCdnPackageUrl("jsdelivr", stripJsdelivrNpmPrefix(path))
      : undefined;
  },
};
