import { posix } from "node:path";
import type { BuildOptions, Loader } from "esbuild";

const STANDARD_LOADERS: Record<string, Loader> = {
  ".mjs": "js",
  ".cjs": "js",
  ".js": "js",
  ".jsx": "jsx",
  ".mts": "ts",
  ".cts": "ts",
  ".ts": "ts",
  ".tsx": "tsx",
  ".json": "json",
  ".css": "css",
  ".wasm": "file",
  ".svg": "file",
  ".png": "file",
  ".jpg": "file",
  ".jpeg": "file",
  ".woff": "file",
  ".woff2": "file",
};

const DEFAULT_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".css", ".json", ".mjs", ".cjs"];

interface RemoteModule {
  url: string;
  contents: Uint8Array;
  contentType: string;
}

/** Fetches each URL once per build; missing extensionless files can probe npm-style paths. */
export function createRemoteModuleLoader(
  fetchModule: typeof globalThis.fetch,
  options: BuildOptions,
) {
  const requests = new Map<string, Promise<RemoteModule | undefined>>();
  const extensions = options.resolveExtensions ?? DEFAULT_EXTENSIONS;

  function fetchOnce(url: string): Promise<RemoteModule | undefined> {
    let pending = requests.get(url);
    if (!pending) {
      pending = (async () => {
        let response: Response;
        try {
          response = await fetchModule(url);
        } catch (error) {
          throw new Error(`Could not fetch CDN module ${url}: ${String(error)}`, { cause: error });
        }
        if (response.status === 404) return;
        if (!response.ok)
          throw new Error(`Could not load CDN module ${url} (HTTP ${response.status})`);
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("text/html")) {
          throw new Error(`Expected a CDN module at ${url}, but received HTML`);
        }
        const finalUrl = response.url || url;
        if (!/^https?:\/\//u.test(finalUrl))
          throw new Error(`Unsupported CDN response URL: ${finalUrl}`);
        return {
          url: finalUrl,
          contents: new Uint8Array(await response.arrayBuffer()),
          contentType,
        };
      })();
      requests.set(url, pending);
    }
    return pending;
  }

  return {
    clear(): void {
      requests.clear();
    },
    async load(url: string, probeExtensions: boolean): Promise<RemoteModule> {
      const target = new URL(url);
      if (!probeExtensions || !target.pathname.endsWith("/")) {
        const direct = await fetchOnce(url);
        if (direct) return direct;
      }
      if (probeExtensions && !posix.extname(target.pathname)) {
        const pathname = target.pathname.replace(/\/$/u, "");
        const extensionCandidates = target.pathname.endsWith("/")
          ? []
          : extensions.map((extension) => pathname + extension);
        const indexCandidates = extensions.map((extension) => `${pathname}/index${extension}`);
        for (const candidate of [...extensionCandidates, ...indexCandidates]) {
          target.pathname = candidate;
          const module = await fetchOnce(target.href);
          if (module) return module;
        }
      }
      throw new Error(`Could not load CDN module ${url} (HTTP 404)`);
    },
  };
}

/** Chooses an esbuild loader from user overrides, response metadata, or the final path. */
export function selectRemoteModuleLoader(
  module: RemoteModule,
  fallbackLoader: Loader,
  overrides: BuildOptions["loader"],
): Loader {
  const extension = posix.extname(new URL(module.url).pathname);
  return (
    overrides?.[extension] ??
    (module.contentType.includes("javascript") ? "js" : undefined) ??
    STANDARD_LOADERS[extension] ??
    fallbackLoader
  );
}
