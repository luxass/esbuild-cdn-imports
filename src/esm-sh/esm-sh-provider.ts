import type { CdnProvider } from "../cdn-provider";
import { isCommonJsImport } from "../package-entries";
import { readEsmShBuildFailure } from "./esm-sh-build-failure";
import { readEsmShBuildFileVariant } from "./esm-sh-build-variant";
import {
  buildEsmShPackageUrl,
  ESM_SH_BUILD_TARGETS,
  readEsmShBuiltPackageUrl,
  readEsmShModulePackage,
  toEsmShPublishedFileUrl,
} from "./esm-sh-package-url";

/** esm.sh builds every package import. Its package URL re-exports versioned build paths. */
export const esmShProvider: CdnProvider = {
  name: "esm",
  label: "esm.sh",
  hosts: ["esm.sh"],
  buildTargets: ESM_SH_BUILD_TARGETS,

  // A build accepts conditions, so it can match a browser build with custom conditions. It is
  // made for browsers: for Node, some builds export nothing (vue@3.5.13), and a package whose
  // entry is JSON has no build at all.
  selectAutoMode: (_request, esbuildOptions) =>
    esbuildOptions.platform === "node" ? "published" : "cdn-build",
  // A build is an ES module, so require() of it gives a namespace with the CommonJS value under
  // `default`. esm.sh serves a stylesheet or other asset as it is.
  buildsImport: ({ kind }) => !isCommonJsImport(kind),
  buildPackageUrl: buildEsmShPackageUrl,
  toPublishedFileUrl: toEsmShPublishedFileUrl,

  isBuiltModuleUrl: (url) => !url.searchParams.has("raw"),
  readBuiltPackageUrl: readEsmShBuiltPackageUrl,
  readModulePackage: readEsmShModulePackage,
  readBuildFileVariant: readEsmShBuildFileVariant,
  readBuildFailure: readEsmShBuildFailure,
};
