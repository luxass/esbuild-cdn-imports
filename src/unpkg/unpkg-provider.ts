import type { CdnProvider } from "../cdn-provider";
import { isCommonJsImport } from "../package-entries";
import { readUnpkgEsmBuildFailure } from "./unpkg-esm-build-failure";
import { readUnpkgEsmBuildFileVariant } from "./unpkg-esm-build-variant";
import {
  buildUnpkgEsmPackageUrl,
  readUnpkgEsmBuiltPackageUrl,
  readUnpkgModulePackage,
  UNPKG_ESM_BUILD_TARGETS,
  UNPKG_ESM_HOST,
} from "./unpkg-esm-package-url";

/** unpkg.com serves published files. esm.unpkg.com builds a package when its mode is `cdn-build`. */
export const unpkgProvider: CdnProvider = {
  name: "unpkg",
  label: "UNPKG",
  hosts: ["unpkg.com", UNPKG_ESM_HOST],
  buildTargets: UNPKG_ESM_BUILD_TARGETS,

  // esm.unpkg.com caches a build by its path and ignores the options of later requests, so a
  // build is only used on request.
  selectAutoMode: () => "published",
  // A build is an ES module, so require() of it gives a namespace and not the CommonJS value.
  buildsImport: ({ kind }) => !isCommonJsImport(kind),
  // esm.unpkg.com may answer with a cached build that lacks this request's options. The URL is
  // still the module ID, so that the app and every build name one module for one package.
  buildPackageUrl: buildUnpkgEsmPackageUrl,

  isBuiltModuleUrl: (url) => url.hostname === UNPKG_ESM_HOST && !url.searchParams.has("raw"),
  readBuiltPackageUrl: readUnpkgEsmBuiltPackageUrl,
  readModulePackage: readUnpkgModulePackage,
  readBuildFileVariant: readUnpkgEsmBuildFileVariant,
  readBuildFailure: readUnpkgEsmBuildFailure,
};
