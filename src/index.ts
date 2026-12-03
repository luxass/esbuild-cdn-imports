import { builtinModules } from "node:module";
import { posix } from "node:path";
import { normalize } from "node:path/posix";

import type { SupportedCDNS } from "cdn-resolve";
import { normalizeCdnUrl, parsePackage } from "cdn-resolve";
import type { Loader, OnResolveArgs, OnResolveResult, Plugin, PluginBuild } from "esbuild";

import { canShareJsdelivrRoot, fetchVerifiedJsdelivrRoot } from "./jsdelivr-esm-identity";
import { isCdnUrlPath, probeCommonJsUrl, resolveCdnUrlPath } from "./module-url";
import type { CdnPackageManifest } from "./package-entries";
import {
  getDeclaredDependency,
  isCommonJsImport,
  PackageExportError,
  selectPackageEntry,
} from "./package-entries";
import type { CdnRequestOptions } from "./provider-requests";
import { buildProviderRequest } from "./provider-requests";

export type { CdnRequestOptions } from "./provider-requests";

export interface Options {
  /**
   * The CDN to use for resolving imports.
   * @default "esm"
   */
  cdn?: SupportedCDNS;

  /**
   * Optional provider-side settings for npm requests. Does not change explicit URL imports.
   * When omitted, the plugin resolves package entries as usual.
   */
  cdnOptions?: CdnRequestOptions;

  /**
   * Exclude certain packages from being resolved by the CDN.
   */
  exclude?: string[];

  /**
   * Versions to use for certain packages.
   */
  versions?: Record<string, string>;

  /**
   * The default loader to use for files, that doesn't have a file extension
   * @default js
   */
  defaultLoader?: Loader;

  /**
   * A callback that is called when a relative import is encountered.
   * @param {OnResolveArgs} args The arguments passed to the `onResolve` callback.
   * @param {PluginBuild} build The `PluginBuild` instance.
   * @returns {ReturnType<Parameters<PluginBuild["onResolve"]>[1]>} The result of the `onResolve` callback.
   */
  relativeImportsHandler?: (
    args: OnResolveArgs,
    build: PluginBuild,
  ) => ReturnType<Parameters<PluginBuild["onResolve"]>[1]>;

  /**
   * Use jsdelivr ESM for resolving imports.
   * @default true
   */
  useJsdelivrEsm?: boolean;

  /**
   * Enable debug logging
   * @default false
   */
  debug?: boolean;
}

function resolveOptions(options?: Options) {
  const cdn = options?.cdn ?? options?.cdnOptions?.cdn ?? "esm";
  if (options?.cdnOptions && options.cdnOptions.cdn !== cdn) {
    throw new Error(`CDN request options for ${options.cdnOptions.cdn} do not match ${cdn}`);
  }
  return {
    cdn,
    cdnOptions: options?.cdnOptions,
    exclude: options?.exclude || [],
    versions: options?.versions || {},
    defaultLoader: options?.defaultLoader || "js",
    relativeImportsHandler: options?.relativeImportsHandler,
    useJsdelivrEsm: options?.useJsdelivrEsm == null ? true : options.useJsdelivrEsm,
    debug: options?.debug || false,
  };
}

// https://esbuild.github.io/api/#resolve-extensions
const RESOLVE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".json"];

// Extensions to try for CJS requires that don't specify an extension
const CJS_EXTENSIONS = [".js", ".json", ".node", ".cjs"];

function isExternal(module: string, external: string[]) {
  if (!Array.isArray(external)) {
    throw new TypeError("external must be an array");
  }

  return external.find((it) => it === module || module.startsWith(`${it}/`));
}

const URL_RE = /^https?:\/\//;
const NPM_PATH_RE = /^\/npm\//;

// normalize jsdelivr paths that might include /npm/ prefix
function normalizeJsdelivrPath(pathname: string): string {
  return pathname.replace(NPM_PATH_RE, "/");
}

function normalizePath(cdn: SupportedCDNS, path: string): string {
  // first normalize the path using posix style
  const normalized = normalize(path);

  // convert backslashes to forward slashes and remove duplicate slashes
  const normalizedPath = normalized.replace(/\\+/g, "/").replace(/\/{2,}/g, "/");

  // ensure we have exactly one leading slash
  const withLeadingSlash = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;

  return normalizeCdnUrl(cdn, withLeadingSlash);
}

interface CdnModuleData {
  packageUrl?: string;
  jsdelivrEsm?: boolean;
  raw?: boolean;
  manifest?: CdnPackageManifest;
}

export function CDNImports(options?: Options): Plugin {
  const resolvedOptions = resolveOptions(options);

  const debugLog = (...args: any[]) => {
    if (resolvedOptions.debug) {
      // eslint-disable-next-line no-console
      console.debug("[CDNImports]", ...args);
    }
  };

  return {
    name: "esbuild-cdn-imports",
    setup(build) {
      const externals = [
        ...(build.initialOptions.external || []),
        ...builtinModules,
        ...builtinModules.map((it) => `node:${it}`),
      ];

      // keep track of package.json contents to avoid refetching
      const packageJsonCache = new Map<string, CdnPackageManifest>();
      const jsdelivrRootTransforms = new Map<string, Promise<Uint8Array | undefined>>();
      build.onStart(() => jsdelivrRootTransforms.clear());

      async function getPackageJson(packageName: string, version: string) {
        const cacheKey = `${packageName}@${version}`;
        const cached = packageJsonCache.get(cacheKey);
        if (cached) return cached;

        const url = normalizePath(resolvedOptions.cdn, `${packageName}@${version}/package.json`);

        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(
            `Failed to fetch package.json for ${packageName}@${version}: ${res.status}`,
          );
        }

        const pkg = (await res.json()) as CdnPackageManifest;
        packageJsonCache.set(cacheKey, pkg);
        return pkg;
      }

      function rootSelectsSameEntry(
        manifest: CdnPackageManifest,
        entry: string,
        kind: OnResolveArgs["kind"],
      ): boolean {
        try {
          return selectPackageEntry(manifest, undefined, kind, build.initialOptions) === entry;
        } catch (error) {
          if (!(error instanceof PackageExportError)) throw error;
          return false;
        }
      }

      async function resolveNpmPackage(
        parsed: ReturnType<typeof parsePackage>,
        kind: OnResolveArgs["kind"],
      ): Promise<OnResolveResult> {
        const packagePath = `${parsed.name}@${parsed.version}`;
        if (resolvedOptions.cdnOptions) {
          const { url, raw } = buildProviderRequest(
            packagePath + (parsed.path ?? ""),
            resolvedOptions.cdnOptions,
          );
          const manifest = raw
            ? await getPackageJson(parsed.name, parsed.version).catch((error: unknown) => {
                debugLog("Could not load raw package metadata:", error);
                return undefined;
              })
            : undefined;
          return {
            path: url.href,
            namespace: "cdn-imports",
            pluginData: { raw, manifest } satisfies CdnModuleData,
          };
        }
        let manifest: CdnPackageManifest;
        try {
          manifest = await getPackageJson(parsed.name, parsed.version);
        } catch (error) {
          debugLog("Could not load package metadata:", error);
          return {
            path: normalizePath(resolvedOptions.cdn, packagePath + (parsed.path ?? "")),
            namespace: "cdn-imports",
          };
        }
        let subpath: string;
        try {
          subpath = selectPackageEntry(manifest, parsed.path, kind, build.initialOptions);
        } catch (error) {
          if (!(error instanceof PackageExportError)) throw error;
          return { errors: [{ text: error.message }] };
        }
        const url = new URL(normalizePath(resolvedOptions.cdn, packagePath + subpath));
        const commonJs = isCommonJsImport(kind);
        let path =
          commonJs && parsed.path && manifest.exports === undefined
            ? await probeCommonJsUrl(url, CJS_EXTENSIONS)
            : url.href;
        const jsdelivrEsm =
          !commonJs && resolvedOptions.cdn === "jsdelivr" && resolvedOptions.useJsdelivrEsm;
        if (
          jsdelivrEsm &&
          (build.initialOptions.platform ?? "browser") === "browser" &&
          // These loaders use the esbuild module ID to name their output file.
          resolvedOptions.defaultLoader !== "file" &&
          resolvedOptions.defaultLoader !== "copy" &&
          canShareJsdelivrRoot(parsed.version, subpath, manifest.module) &&
          (!parsed.path || rootSelectsSameEntry(manifest, subpath, kind))
        ) {
          // jsDelivr-generated imports use the root URL. esbuild needs that URL before onLoad.
          const rootUrl = normalizePath("jsdelivr", `${packagePath}/+esm`);
          let verified = jsdelivrRootTransforms.get(rootUrl);
          if (!verified) {
            verified = fetchVerifiedJsdelivrRoot(rootUrl, url);
            jsdelivrRootTransforms.set(rootUrl, verified);
          }
          if (await verified) path = rootUrl;
        }
        return {
          path,
          namespace: "cdn-imports",
          pluginData: { jsdelivrEsm, manifest } satisfies CdnModuleData,
        };
      }

      // intercept import paths starting with "http:" and "https:" so esbuild doesn't attempt to map them to a file system location
      build.onResolve({ filter: URL_RE }, (args) => ({
        path: args.path,
        namespace: "cdn-imports",
      }));

      // intercept all import paths inside downloaded files and resolve them against the original URL of the downloaded file
      build.onResolve({ filter: /.*/, namespace: "cdn-imports" }, async (args) => {
        debugLog("Intercepted import from CDN:", args);

        if (isExternal(args.path, externals)) {
          return {
            external: true,
            path: args.path,
          };
        }

        const parent = args.pluginData as CdnModuleData | undefined;
        const commonJs = isCommonJsImport(args.kind);
        if (isCdnUrlPath(args.path)) {
          const url = resolveCdnUrlPath(args.path, parent?.packageUrl ?? args.importer);
          return {
            path: commonJs ? await probeCommonJsUrl(url, CJS_EXTENSIONS) : url.href,
            namespace: "cdn-imports",
            pluginData: {
              raw: parent?.raw,
              manifest: args.path.startsWith("/") ? undefined : parent?.manifest,
            } satisfies CdnModuleData,
          };
        }

        // Only bare package imports go through npm metadata and provider transforms.
        if (!args.path.startsWith(".")) {
          const path = args.path;
          const parsed = parsePackage(path);
          if (parent?.manifest) {
            const dependencyVersion = getDeclaredDependency(parent.manifest, parsed.name);
            if (dependencyVersion && path === parsed.name + (parsed.path ?? "")) {
              parsed.version = resolvedOptions.versions[parsed.name] ?? dependencyVersion;
              return resolveNpmPackage(parsed, args.kind);
            }
          }

          if (resolvedOptions.cdnOptions) {
            parsed.version = resolvedOptions.versions[parsed.name] ?? parsed.version;
            return resolveNpmPackage(parsed, args.kind);
          }

          // check if this is a package with a subpath (e.g., @modelcontextprotocol/sdk/types.js)
          const isPackageWithSubpath = path.includes("/") && !path.startsWith("http");

          if (isPackageWithSubpath) {
            // for packages with subpaths, try to resolve them directly
            try {
              // first try with the path as is
              const url = normalizePath(resolvedOptions.cdn, path);
              const response = await fetch(url, { method: "HEAD" });
              if (response.ok) {
                debugLog("Package with subpath exists, using directly:", url);
                return {
                  path: url,
                  namespace: "cdn-imports",
                  pluginData: {
                    jsdelivrEsm:
                      !commonJs &&
                      resolvedOptions.useJsdelivrEsm &&
                      resolvedOptions.cdn === "jsdelivr",
                  },
                };
              }

              // if that fails, try parsing as a package
              const parsed = parsePackage(path);
              if (resolvedOptions.versions[parsed.name]) {
                parsed.version = resolvedOptions.versions[parsed.name]!;
              }

              // try with the parsed package
              const packageUrl = normalizePath(
                resolvedOptions.cdn,
                `${parsed.name}@${parsed.version}${parsed.path || ""}`,
              );

              const packageResponse = await fetch(packageUrl, { method: "HEAD" });

              if (packageResponse.ok) {
                debugLog("Package with subpath resolved, using:", packageUrl);

                return {
                  path: packageUrl,
                  namespace: "cdn-imports",
                  pluginData: {
                    jsdelivrEsm:
                      !commonJs &&
                      resolvedOptions.useJsdelivrEsm &&
                      resolvedOptions.cdn === "jsdelivr",
                  },
                };
              }
            } catch (e) {
              debugLog("Failed to resolve package with subpath:", e);
              // continue with regular resolution
            }
          } else {
            // for regular paths, try to fetch the url directly first
            try {
              const url = normalizePath(resolvedOptions.cdn, path);
              const response = await fetch(url, { method: "HEAD" });

              debugLog("Direct URL check:", { url, redirected: response.redirected });

              if (response.ok && !response.redirected) {
                debugLog("URL exists, using directly:", url);
                return {
                  path: url,
                  namespace: "cdn-imports",
                  pluginData: {
                    jsdelivrEsm:
                      !commonJs &&
                      resolvedOptions.useJsdelivrEsm &&
                      resolvedOptions.cdn === "jsdelivr",
                  },
                };
              }
            } catch (e) {
              debugLog("Failed to fetch URL directly:", e);
              // continue with regular resolution
            }
          }

          if (resolvedOptions.versions[parsed.name]) {
            parsed.version = resolvedOptions.versions[parsed.name]!;
          }
          return resolveNpmPackage(parsed, args.kind);
        }

        return null;
      });

      // handle initial module resolution from source code
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === "entry-point") {
          return null;
        }

        if (args.path.startsWith(".")) {
          if (resolvedOptions.relativeImportsHandler) {
            return resolvedOptions.relativeImportsHandler(args, build);
          }
          return null;
        }

        // handle paths that start with /npm/ for jsdelivr
        if (args.path.startsWith("/npm/") && resolvedOptions.cdn === "jsdelivr") {
          const normalizedPath = normalizeJsdelivrPath(args.path);
          debugLog("Normalized /npm/ path:", { original: args.path, normalized: normalizedPath });

          return {
            path: normalizePath(resolvedOptions.cdn, normalizedPath),
            namespace: "cdn-imports",
          };
        }

        // cdn-resolve v3 only parses npm names; runtime schemes can still be external.
        if (/^[a-z][a-z\d+.-]*:/iu.test(args.path) && isExternal(args.path, externals)) {
          return { external: true, path: args.path };
        }

        try {
          const parsed = parsePackage(args.path);

          if (resolvedOptions.exclude.includes(parsed.name)) {
            return null;
          }

          if (isExternal(args.path, externals)) {
            return {
              external: true,
              path: args.path,
            };
          }

          if (resolvedOptions.versions[parsed.name]) {
            parsed.version = resolvedOptions.versions[parsed.name]!;
          }

          return resolveNpmPackage(parsed, args.kind);
        } catch (e) {
          debugLog("Error parsing package:", e);
          return null;
        }
      });

      build.onLoad(
        {
          filter: /.*/,
          namespace: "cdn-imports",
        },
        async (args) => {
          debugLog("Loading:", args.path);

          const context = args.pluginData as CdnModuleData | undefined;
          const hasJsdelivrEsm = context?.jsdelivrEsm;

          const requestUrl = new URL(args.path);
          if (
            resolvedOptions.useJsdelivrEsm &&
            resolvedOptions.cdn === "jsdelivr" &&
            hasJsdelivrEsm &&
            !requestUrl.pathname.endsWith("/+esm")
          ) {
            requestUrl.pathname = requestUrl.pathname.replace(/\/$/u, "") + "/+esm";
          }

          // Reuse the root response already checked during resolution, rather than fetching it twice.
          const verifiedRoot = await jsdelivrRootTransforms.get(requestUrl.href);
          if (verifiedRoot) {
            return {
              contents: verifiedRoot,
              loader: resolvedOptions.defaultLoader,
              pluginData: { packageUrl: requestUrl.href } satisfies CdnModuleData,
            };
          }

          debugLog("Load URL:", requestUrl.href);
          const res = await fetch(requestUrl).catch((error: unknown) => {
            throw new Error(`Failed to fetch CDN module ${requestUrl.href}`, { cause: error });
          });
          const responseUrl = res.url || requestUrl.href;

          if (!res.ok) {
            throw new Error(`failed to load ${responseUrl}: ${res.status}`);
          }

          let loader: Loader = resolvedOptions.defaultLoader;
          const ext = posix.extname(new URL(responseUrl).pathname);

          if (RESOLVE_EXTENSIONS.includes(ext)) {
            loader = ext.slice(1) as Loader;
          } else if (ext === ".mjs" || ext === ".cjs") {
            loader = "js";
          }

          debugLog("Loaded file:", { url: res.url, loader });

          return {
            contents: new Uint8Array(await res.arrayBuffer()),
            loader,
            pluginData: {
              packageUrl: responseUrl,
              raw: context?.raw,
              manifest:
                context?.raw || (!hasJsdelivrEsm && resolvedOptions.cdn !== "esm")
                  ? context?.manifest
                  : undefined,
            } satisfies CdnModuleData,
          };
        },
      );
    },
  };
}
