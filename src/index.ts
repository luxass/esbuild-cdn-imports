import type { Plugin } from "esbuild";

import { createCdnImportsContext } from "./cdn-imports-context";
import { resolveCdnModuleImport } from "./cdn-module-import-resolver";
import { loadCdnModule } from "./cdn-module-loader";
import { URL_RE } from "./import-specifier";
import type { Options } from "./plugin-options";
import { resolveCdnImportsOptions } from "./plugin-options";
import { DISABLED_MODULE_NAMESPACE } from "./raw-package-resolver";
import { resolveSourceImport } from "./source-import-resolver";

export type { Options } from "./plugin-options";
export type { CdnRequestOptions } from "./provider-requests";

/** Creates the esbuild plugin; throws here when `cdnOptions` names a different CDN than `cdn`. */
export function CDNImports(options?: Options): Plugin {
  const resolvedOptions = resolveCdnImportsOptions(options);

  return {
    name: "esbuild-cdn-imports",
    setup(build) {
      const context = createCdnImportsContext(build, resolvedOptions);

      // A context can rebuild for hours. Each build asks again what a tag or range resolves to.
      build.onStart(() => {
        context.packageManifestStore.clear();
        context.rawFileProbe.clear();
      });

      // intercept import paths starting with "http:" and "https:" so esbuild doesn't attempt to map them to a file system location
      build.onResolve({ filter: URL_RE }, (args) => ({
        // Normalised, so that this ID equals the one a relative import of the same file gets.
        path: new URL(args.path).href,
        namespace: "cdn-imports",
      }));

      // intercept all import paths inside downloaded files and resolve them against the original URL of the downloaded file
      build.onResolve({ filter: /.*/, namespace: "cdn-imports" }, (args) =>
        resolveCdnModuleImport(context, args),
      );

      // handle initial module resolution from source code
      build.onResolve({ filter: /.*/ }, (args) => resolveSourceImport(context, args));

      // A module that a package's browser field maps to false is an empty CommonJS module.
      build.onLoad({ filter: /.*/, namespace: DISABLED_MODULE_NAMESPACE }, () => ({
        contents: "module.exports = {};",
        loader: "js",
      }));

      build.onLoad(
        {
          filter: /.*/,
          namespace: "cdn-imports",
        },
        (args) => loadCdnModule(context, args),
      );
    },
  };
}
