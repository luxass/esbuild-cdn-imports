import { isBuiltin } from "node:module";
import { isAbsolute } from "node:path";
import { parsePackage } from "cdn-resolve";
import type { SupportedCDNS } from "cdn-resolve";
import type { Loader, OnResolveArgs, Plugin, PluginBuild } from "esbuild";
import { createCdnProvider, qualifyNpmSpecifier } from "./cdn-providers";
import type { CdnPackageContext } from "./cdn-providers";
import { createRemoteModuleLoader, selectRemoteModuleLoader } from "./remote-modules";

export interface Options {
  /** npm CDN for bare imports. Defaults to esm.sh (`esm`). */
  cdn?: SupportedCDNS;
  /** Package names to resolve locally or leave external when imported by a CDN module. */
  exclude?: string[];
  /** Package versions for imports that do not specify a version. */
  versions?: Record<string, string>;
  /** Loader for remote files with an unknown media type or extension. Defaults to `js`. */
  defaultLoader?: Loader;
  /** Optionally handles local relative imports before esbuild resolves them normally. */
  relativeImportsHandler?: (
    args: OnResolveArgs,
    build: PluginBuild,
  ) => ReturnType<Parameters<PluginBuild["onResolve"]>[1]>;
  /** Use jsDelivr's transformed ESM in browser builds. Defaults to `true`. */
  useJsdelivrEsm?: boolean;
  /** Use esm.unpkg.com instead of UNPKG's published package files. Defaults to `false`. */
  useUnpkgEsm?: boolean;
  /** Fetch implementation for CDN requests, such as a proxy-aware client. Defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Logs CDN requests and resolved URLs. */
  debug?: boolean;
}

const REMOTE_NAMESPACE = "cdn-imports";
const HTTP_URL = /^https?:\/\//iu;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/iu;
const RELATIVE_PATH = /^\.{1,2}(?:[\\/]|$)/u;

interface RemoteContext {
  url: string;
  packageContext?: CdnPackageContext;
  probeExtensions?: boolean;
}

function matchesExternal(specifier: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes("*")) return specifier === pattern || specifier.startsWith(`${pattern}/`);
    const expression = pattern
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${expression}$`, "u").test(specifier);
  });
}

function getPackageName(specifier: string): string {
  return parsePackage(specifier).name;
}

/** Bundles npm and explicit HTTP(S) imports with esbuild using the selected CDN. */
export function CDNImports(options: Options = {}): Plugin {
  return {
    name: "esbuild-cdn-imports",
    setup(build) {
      const { initialOptions } = build;
      const platform = initialOptions.platform ?? "browser";
      const fetchModule: typeof globalThis.fetch =
        options.fetch ?? ((input, init) => globalThis.fetch(input, init));
      const provider = createCdnProvider({
        cdn: options.cdn ?? "esm",
        platform,
        conditions: initialOptions.conditions ?? ["module"],
        mainFields: initialOptions.mainFields,
        jsdelivrEsm: options.useJsdelivrEsm ?? true,
        unpkgEsm: options.useUnpkgEsm ?? false,
        fetchModule,
      });
      const remote = createRemoteModuleLoader(fetchModule, initialOptions);
      build.onStart(() => {
        provider.clear();
        remote.clear();
      });

      build.onResolve({ filter: /.*/ }, async (args) => {
        const fromRemote = args.namespace === REMOTE_NAMESPACE;
        if (args.namespace && args.namespace !== "file" && !fromRemote) return;
        const context = fromRemote ? (args.pluginData as RemoteContext | undefined) : undefined;
        const specifier = args.path;
        if (matchesExternal(specifier, initialOptions.external ?? [])) {
          return { path: specifier, external: true };
        }
        if (HTTP_URL.test(specifier)) {
          return { path: new URL(specifier).href, namespace: REMOTE_NAMESPACE };
        }
        if (
          fromRemote &&
          (RELATIVE_PATH.test(specifier) || specifier.startsWith("/") || args.kind === "url-token")
        ) {
          const url = new URL(specifier, context?.url ?? args.importer);
          if (!HTTP_URL.test(url.href)) return;
          return { path: url.href, namespace: REMOTE_NAMESPACE, pluginData: context };
        }
        if (!fromRemote && RELATIVE_PATH.test(specifier)) {
          return options.relativeImportsHandler?.(args, build);
        }
        if (isBuiltin(specifier)) {
          if (platform === "node") return { path: specifier, external: true };
          if (!fromRemote) return;
          throw new Error(`Node built-in ${specifier} is not available in a ${platform} bundle`);
        }
        if (args.kind === "entry-point" || args.kind === "url-token" || isAbsolute(specifier))
          return;
        if (URL_SCHEME.test(specifier) || specifier.startsWith("#")) {
          if (!fromRemote) return;
          throw new Error(
            `Unsupported import ${specifier} in CDN module ${context?.url ?? args.importer}`,
          );
        }
        const packageName = getPackageName(specifier);
        if (options.exclude?.includes(packageName) || initialOptions.packages === "external") {
          return fromRemote ? { path: specifier, external: true } : undefined;
        }
        const qualified = qualifyNpmSpecifier(
          specifier,
          options.versions ?? {},
          context?.packageContext,
        );
        const resolution = await provider.resolvePackage(qualified, args.kind);
        const url = resolution.url.href;
        const resolved: RemoteContext = { ...resolution, url };
        if (options.debug) console.debug(`[CDNImports] ${specifier} → ${url}`);
        return { path: url, namespace: REMOTE_NAMESPACE, pluginData: resolved };
      });

      build.onLoad({ filter: /.*/, namespace: REMOTE_NAMESPACE }, async (args) => {
        const context = args.pluginData as RemoteContext | undefined;
        const module = await remote.load(args.path, context?.probeExtensions ?? false);
        return {
          contents: module.contents,
          loader: selectRemoteModuleLoader(
            module,
            options.defaultLoader ?? "js",
            initialOptions.loader,
          ),
          pluginData: { ...context, url: module.url } satisfies RemoteContext,
        };
      });
    },
  };
}
