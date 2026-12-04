import type { OnResolveArgs, OnResolveResult, Plugin } from "esbuild";

import { createCdnImportsContext } from "./cdn-imports-context";
import { resolveCdnModuleImport } from "./cdn-module-import-resolver";
import { loadCdnModule } from "./cdn-module-loader";
import { isExternalImport, URL_RE } from "./import-specifier";
import { resolveEmittedFileUnderPlainName } from "./module-loader-selection";
import { withSafeHookMessages } from "./plugin-messages";
import type { Options } from "./plugin-options";
import { resolveCdnImportsOptions } from "./plugin-options";
import { DISABLED_MODULE_CONTENTS, DISABLED_MODULE_NAMESPACE } from "./published-package-resolver";
import {
  loadSharedPackageCommonJsView,
  resolveCdnBuildOfCommonJsView,
  SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
} from "./shared-package-commonjs-view";
import { resolveSourceImport } from "./source-import-resolver";

export type {
  CdnBuildOptions,
  CdnName,
  DuplicatesReport,
  Options,
  PackageMode,
  PackageResolveOverride,
  PackageResolveRequest,
  PackageSettings,
} from "./plugin-options";
export type { NetworkOptions, NetworkProtocol } from "./network-policy";
export type { LimitsOptions } from "./request-limits";
export type { CacheOptions } from "./cdn-response-cache";
export type { LockfileOptions } from "./package-version-lockfile";

/** Creates the esbuild plugin; throws here when an option is invalid or was removed in version 3. */
export function CDNImports(options?: Options): Plugin {
  const resolvedOptions = resolveCdnImportsOptions(options);

  return {
    name: "esbuild-cdn-imports",
    setup(esbuild) {
      // Each hook below is registered through this object. It escapes control characters in
      // the messages of a hook, and turns an error that the plugin wrote for the user into a
      // build error on the import, without a stack.
      const build = withSafeHookMessages(esbuild);
      const context = createCdnImportsContext(build, resolvedOptions);
      // A file that esbuild emits gets a module ID with no query, whichever hook resolves it.
      const emittedFile = <Result extends OnResolveResult | null | undefined>(
        args: OnResolveArgs,
        result: Result,
      ) => resolveEmittedFileUnderPlainName(context, args, result);

      // A context can rebuild for hours. Each build asks again what a tag or range resolves to.
      build.onStart(() => context.startBuild());

      // The lockfile gets the versions that this build got for tags and ranges.
      build.onEnd((result) => context.endBuild(result));

      // A CommonJS view imports one module: the CDN build that it is a view of. This hook is
      // the first, so that the build gets the data of the view and not that of a plain URL.
      build.onResolve({ filter: /.*/, namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE }, (args) =>
        resolveCdnBuildOfCommonJsView(args),
      );

      // intercept import paths starting with "http:" and "https:" so esbuild doesn't attempt to map them to a file system location
      build.onResolve({ filter: URL_RE }, async (args) => {
        // A URL inside a provider's build may name a package, which has its own plan.
        if (args.namespace === "cdn-imports") {
          return emittedFile(args, await resolveCdnModuleImport(context, args));
        }
        // esbuild reads its `external` option after the plugins, so the plugin reads it here.
        // A `url()` token of a stylesheet with a URL stays in the output, as in esbuild alone.
        if (
          args.kind === "url-token" ||
          isExternalImport(args.path, build.initialOptions.external ?? [])
        ) {
          return { external: true, path: args.path };
        }
        return emittedFile(args, {
          // Normalised, so that this ID equals the one a relative import of the same file gets.
          path: new URL(args.path).href,
          namespace: "cdn-imports",
        });
      });

      // intercept all import paths inside downloaded files and resolve them against the original URL of the downloaded file
      build.onResolve({ filter: /.*/, namespace: "cdn-imports" }, async (args) =>
        emittedFile(args, await resolveCdnModuleImport(context, args)),
      );

      // handle initial module resolution from source code
      build.onResolve({ filter: /.*/ }, async (args) =>
        emittedFile(args, await resolveSourceImport(context, args)),
      );

      // A module that a package's browser field maps to false is an empty CommonJS module.
      build.onLoad({ filter: /.*/, namespace: DISABLED_MODULE_NAMESPACE }, () => ({
        contents: DISABLED_MODULE_CONTENTS,
        loader: "js",
      }));

      // A require() of a shared package gets a generated module that hands it the CDN build.
      build.onLoad({ filter: /.*/, namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE }, (args) =>
        loadSharedPackageCommonJsView(args),
      );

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
