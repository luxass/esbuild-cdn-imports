import { buildESMUrl, buildJSDelivrUrl, buildUnpkgUrl, parsePackage } from "cdn-resolve";
import type { SupportedCDNS } from "cdn-resolve";
import type { OnResolveArgs } from "esbuild";
import { exports as resolveExports, legacy } from "resolve.exports";
import type { Exports } from "resolve.exports";

export type BuildPlatform = "browser" | "node" | "neutral";

interface PackageManifest {
  name: string;
  exports?: Exports;
  main?: string;
  module?: string;
  browser?: string | Record<string, string | false>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface CdnPackageContext {
  manifest: PackageManifest;
  version: string;
}

interface ProviderSettings {
  cdn: SupportedCDNS;
  platform: BuildPlatform;
  conditions: string[];
  mainFields?: string[];
  jsdelivrEsm: boolean;
  unpkgEsm: boolean;
  fetchModule: typeof globalThis.fetch;
}

function requireCdnUrl(url: URL | undefined, specifier: string): URL {
  if (!url) throw new Error(`Invalid CDN package specifier: ${specifier}`);
  return url;
}

/** Resolves npm specifiers using the selected CDN's transformed or raw module format. */
export function createCdnProvider(settings: ProviderSettings) {
  const manifests = new Map<string, Promise<PackageManifest>>();
  const browser = settings.platform === "browser";

  function buildRawUrl(specifier: string): URL {
    const url = settings.cdn === "unpkg" ? buildUnpkgUrl(specifier) : buildJSDelivrUrl(specifier);
    return requireCdnUrl(url, specifier);
  }

  function getPackageManifest(specifier: string): Promise<PackageManifest> {
    let pending = manifests.get(specifier);
    if (!pending) {
      pending = (async () => {
        const url = buildRawUrl(`${specifier}/package.json`);
        const response = await settings.fetchModule(url);
        if (!response.ok) {
          throw new Error(
            `Could not load package metadata at ${url.href} (HTTP ${response.status})`,
          );
        }
        return (await response.json()) as PackageManifest;
      })();
      manifests.set(specifier, pending);
    }
    return pending;
  }

  return {
    clear(): void {
      manifests.clear();
    },
    async resolvePackage(specifier: string, kind: OnResolveArgs["kind"]) {
      const conditions = settings.conditions;
      if (settings.cdn === "esm") {
        const target = settings.platform === "node" ? "node" : "es2022";
        return {
          url: requireCdnUrl(
            buildESMUrl(specifier, { esbuild: { target, conditions } }),
            specifier,
          ),
        };
      }
      if (settings.cdn === "jsdelivr" && settings.jsdelivrEsm && settings.platform !== "node") {
        return { url: requireCdnUrl(buildJSDelivrUrl(specifier, { esm: true }), specifier) };
      }
      if (settings.cdn === "unpkg" && settings.unpkgEsm) {
        return {
          url: requireCdnUrl(
            buildUnpkgUrl(specifier, {
              esm: { target: settings.platform === "node" ? "node" : "es2022" },
              conditions,
            }),
            specifier,
          ),
        };
      }

      const { name, version, path } = parsePackage(specifier);
      const packageRef = `${name}@${version}`;
      const manifest = await getPackageManifest(packageRef);
      let entry: string;
      if (manifest.exports !== undefined) {
        const mode = kind === "require-call" || kind === "require-resolve" ? "require" : "import";
        const platformConditions = settings.platform === "neutral" ? [] : [settings.platform];
        try {
          const targets = resolveExports(manifest, path ? `.${path}` : ".", {
            conditions: [mode, ...platformConditions, ...conditions],
            unsafe: true,
          });
          if (!targets?.[0]) throw new Error("No matching export condition");
          entry = targets[0];
        } catch (error) {
          throw new Error(`No exported entry for ${specifier}: ${String(error)}`, { cause: error });
        }
      } else if (path) {
        entry = path;
      } else {
        const fields =
          settings.mainFields ?? (browser ? ["browser", "module", "main"] : ["main", "module"]);
        const candidate = legacy(manifest, { fields });
        entry = typeof candidate === "string" ? candidate : "index.js";
      }
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(entry)) {
        throw new Error(`Expected a package-relative entry for ${specifier}`);
      }
      return {
        url: buildRawUrl(`${packageRef}/${entry.replace(/^\.\//u, "").replace(/^\/+/, "")}`),
        packageContext: { manifest, version } satisfies CdnPackageContext,
        probeExtensions: true,
      };
    },
  };
}

/** Applies explicit package versions before inheriting a raw module's npm dependency ranges. */
export function qualifyNpmSpecifier(
  specifier: string,
  versions: Record<string, string>,
  importer?: CdnPackageContext,
): string {
  const { name, version, path } = parsePackage(specifier);
  const unversioned = specifier === `${name}${path ?? ""}`;
  const manifest = importer?.manifest;
  const inherited =
    manifest?.name === name
      ? importer?.version
      : (manifest?.optionalDependencies?.[name] ??
        manifest?.dependencies?.[name] ??
        manifest?.peerDependencies?.[name]);
  const selected = unversioned ? (versions[name] ?? inherited ?? version) : version;
  return `${name}@${selected}${path ?? ""}`;
}
