import { buildCdnPackageUrl } from "../cdn-package-url";
import type { CdnProvider, PackageRequest } from "../cdn-provider";
import { isCommonJsImport } from "../package-entries";
import { isPublishedAssetPath } from "../published-file-probe";
import { readJsdelivrBuildFailure } from "./jsdelivr-build-failure";
import {
  buildJsdelivrEsmPackageUrl,
  readJsdelivrBuiltPackageUrl,
  readJsdelivrRelativeImportBase,
  stripJsdelivrNpmPrefix,
} from "./jsdelivr-package-url";

// jsDelivr only builds ES modules of JavaScript. A require(), a stylesheet import, and an asset
// such as "pkg/style.css" load the published file.
function buildsJsdelivrImport({ kind, subpath }: PackageRequest): boolean {
  if (isCommonJsImport(kind) || kind === "import-rule" || kind === "url-token") return false;
  return !isPublishedAssetPath(subpath);
}

/** jsDelivr serves published files, and builds an ES module of a package or file at `<path>/+esm`. */
export const jsdelivrProvider: CdnProvider = {
  name: "jsdelivr",
  label: "jsDelivr",
  hosts: ["cdn.jsdelivr.net"],
  // A build imports /npm/preact@10.26.9/+esm, never a tag or range.
  buildsNameExactVersions: true,

  selectAutoMode(_request, esbuildOptions) {
    // "/+esm" is a browser build and accepts no settings, so it cannot match a Node build or
    // custom conditions.
    const browserBuild = (esbuildOptions.platform ?? "browser") === "browser";
    const customConditions = (esbuildOptions.conditions?.length ?? 0) > 0;
    return browserBuild && !customConditions ? "cdn-build" : "published";
  },
  buildsImport: buildsJsdelivrImport,
  buildPackageUrl: buildJsdelivrEsmPackageUrl,

  isBuiltModuleUrl: (url) => url.pathname.endsWith("/+esm"),
  readBuiltPackageUrl: readJsdelivrBuiltPackageUrl,

  readBuildFailureWarning(responseUrl, contents) {
    const reason = readJsdelivrBuildFailure(responseUrl, contents);
    // The stub throws when the bundle runs, so a build that succeeds must still say so.
    return reason === undefined
      ? undefined
      : `jsDelivr could not build ${responseUrl.href} as an ES module: ${reason}. The bundle contains jsDelivr's error stub. Set mode: "published" for this package in the "packages" option, or use another CDN for it.`;
  },

  readRelativeImportBase: readJsdelivrRelativeImportBase,

  resolveSourcePath(path) {
    return path.startsWith("/npm/")
      ? buildCdnPackageUrl("jsdelivr", stripJsdelivrNpmPrefix(path))
      : undefined;
  },
};
