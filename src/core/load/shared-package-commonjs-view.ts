import type { OnLoadArgs, OnLoadResult, OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnModuleData } from "../context/cdn-imports-context";

/**
 * The esbuild namespace of the CommonJS views of CDN builds. The path of a module in it is the
 * URL of the build, so a build has one view, whoever requires the package.
 */
export const SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE = "cdn-imports-commonjs-view";

/**
 * The `pluginData` of a CommonJS view. The view hands it to its one import, the CDN build, so
 * that a build that the `auto` mode chose still has its published replacement when the view is
 * the first to ask for it.
 */
export type SharedPackageCommonJsViewData = Pick<CdnModuleData, "publishedFallback">;

/**
 * Writes the source of the CommonJS view of one CDN build: the module that a `require()` of a
 * shared package gets, so that it shares the instance that an `import` of the package gets.
 *
 * A CDN build is an ES module, and esbuild gives a `require()` of it the namespace object, with
 * `__esModule` set. A CommonJS consumer expects `module.exports`, so the view gives:
 *
 * - The build's `default` itself, when it is an object or a function that has every other
 *   export of the build as a property. That is the build of a CommonJS package: its `default`
 *   is `module.exports`. `__esModule` then reads as the package wrote it.
 * - A `Proxy` of `default`, when the build has exports that `default` does not have, as the
 *   build of an ES module package with a default function beside named exports. A property of
 *   `default` wins. Any other key reads the export of the build: its names, `default`, and
 *   `__esModule`, which is true. A write goes to `default`. A `default` that takes no new
 *   properties, as a frozen object, lists only its own keys; the other names stay readable.
 * - The namespace, when `default` is absent or a primitive. `__esModule` is true on it.
 *
 * The module of a build that failed holds published files in its place. When those are
 * CommonJS, esbuild hands their value to the view as it is, and a value without `__esModule`
 * is what the view gives. The source uses no syntax newer than ES5, so that esbuild can lower
 * it to any target.
 */
export function writeCommonJsViewOfCdnBuild(buildUrl: string): string {
  return `var build = require(${JSON.stringify(buildUrl)});
var view = build;
if (build && build.__esModule) {
  var main = build.default;
  if ((typeof main === "object" && main !== null) || typeof main === "function") {
    var mainHasEveryExport = Object.keys(build).every(function (name) {
      return name === "default" || name in main;
    });
    view = mainHasEveryExport
      ? main
      : new Proxy(main, {
          get: function (target, key) {
            return key in target ? target[key] : build[key];
          },
          has: function (target, key) {
            return key in target || (Object.isExtensible(target) && key in build);
          },
          ownKeys: function (target) {
            var keys = Reflect.ownKeys(target);
            if (!Object.isExtensible(target)) return keys;
            return keys.concat(
              Object.keys(build).filter(function (name) {
                return !(name in target);
              })
            );
          },
          getOwnPropertyDescriptor: function (target, key) {
            var own = Reflect.getOwnPropertyDescriptor(target, key);
            if (own || key in target || !Object.isExtensible(target)) return own;
            var exported = Object.getOwnPropertyDescriptor(build, key);
            return (
              exported && {
                value: build[key],
                writable: false,
                enumerable: exported.enumerable,
                configurable: true
              }
            );
          }
        });
  }
}
module.exports = view;
`;
}

/** Resolves a `require()` to the CommonJS view of the CDN build with this module ID; `data` goes on to the build that the view imports. */
export function resolveSharedPackageCommonJsView(
  buildModuleId: string,
  data: SharedPackageCommonJsViewData,
): OnResolveResult {
  return {
    path: buildModuleId,
    namespace: SHARED_PACKAGE_COMMONJS_VIEW_NAMESPACE,
    pluginData: data,
  };
}

/** Loads a CommonJS view: generated source that imports the CDN build whose URL is the path of the view. */
export function loadSharedPackageCommonJsView(args: OnLoadArgs): OnLoadResult {
  return {
    contents: writeCommonJsViewOfCdnBuild(args.path),
    loader: "js",
    pluginData: args.pluginData as SharedPackageCommonJsViewData | undefined,
  };
}

/**
 * Resolves the one import of a CommonJS view: the CDN build itself, under the module ID that an
 * `import` of the package gets. So the bundle holds the build one time.
 */
export function resolveCdnBuildOfCommonJsView(args: OnResolveArgs): OnResolveResult {
  return {
    path: args.path,
    namespace: "cdn-imports",
    pluginData: args.pluginData as SharedPackageCommonJsViewData | undefined,
  };
}
