import { resolve, sep } from "node:path";

import { createCdnImportsContext } from "#core/context";
import {
  loadSharedPackageCommonJsView,
  resolveCdnBuildOfCommonJsView,
  SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
} from "#core/load/commonjs-view";
import { loadCdnModule } from "#core/load/module-loader";
import { resolveEmittedFileUnderPlainName } from "#core/load/select-loader";
import { withSafeHookMessages } from "#core/messages";
import type { Options } from "#core/options";
import { resolveCdnImportsOptions } from "#core/options";
import { resolveCdnModuleImport } from "#core/resolve/cdn-import";
import {
  DISABLED_MODULE_CONTENTS,
  DISABLED_MODULE_NAMESPACE,
} from "#core/resolve/published-package";
import { resolveSourceImport } from "#core/resolve/source-import";
import { isExternalImport, URL_RE } from "#core/resolve/specifier";
import type { OnLoadResult, OnResolveArgs, OnResolveResult, Plugin } from "esbuild";

export type {
  CdnBuildOptions,
  CdnName,
  DuplicatesReport,
  Options,
  PackageMode,
  PackageResolveOverride,
  PackageResolveRequest,
  PackageSettings,
} from "#core/options";
export type { NetworkOptions, NetworkProtocol } from "#core/network/policy";
export type { LimitsOptions } from "#core/network/limits";
export type { CacheOptions } from "#core/network/cache";
export type { LockfileOptions } from "#core/versions/lockfile";

// An absolute path that no file system holds: the root, then a name that says what it is for.
// The name holds no character that Windows forbids in a path, such as `:`.
const CDN_MODULE_DIRECTORY = resolve(sep, "esbuild-plugin-cdn-imports-cdn-module-has-no-directory");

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

      // A module from a CDN has no directory on disk. Without one, esbuild expands a dynamic
      // require("./" + name) in it against the working directory, and bundles local files. A
      // directory that does not exist makes such a require the build error that it is without
      // the plugin.
      const withoutDirectory = <Result extends OnLoadResult | undefined>(result: Result) =>
        result && "contents" in result ? { ...result, resolveDir: CDN_MODULE_DIRECTORY } : result;

      // A module that a package's browser field maps to false is an empty CommonJS module.
      build.onLoad({ filter: /.*/, namespace: DISABLED_MODULE_NAMESPACE }, () => ({
        contents: DISABLED_MODULE_CONTENTS,
        loader: "js",
      }));

      // A require() of a shared package gets a generated module that hands it the CDN build.
      build.onLoad({ filter: /.*/, namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE }, (args) =>
        withoutDirectory(loadSharedPackageCommonJsView(args)),
      );

      build.onLoad({ filter: /.*/, namespace: "cdn-imports" }, async (args) =>
        withoutDirectory(await loadCdnModule(context, args)),
      );
    },
  };
}
