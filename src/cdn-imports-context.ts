import { builtinModules } from "node:module";

import type { PluginBuild } from "esbuild";

import type { CdnPackageManifest } from "./package-entries";
import type { PackageManifestStore } from "./package-manifest-store";
import { createPackageManifestStore } from "./package-manifest-store";
import type { ResolvedCdnImportsOptions } from "./plugin-options";

/** The `pluginData` that resolve and load hooks pass along with a `cdn-imports` module. */
export interface CdnModuleData {
  packageUrl?: string;
  jsdelivrEsm?: boolean;
  raw?: boolean;
  manifest?: CdnPackageManifest;
}

/** State shared by the resolve and load hooks of one plugin `setup` call. */
export interface CdnImportsContext {
  resolvedOptions: ResolvedCdnImportsOptions;
  build: PluginBuild;
  /** The build's `external` option plus Node builtins, with and without the `node:` prefix. */
  externals: string[];
  /** Writes to `console.debug` only when the `debug` option is set. */
  debugLog: (...args: any[]) => void;
  packageManifestStore: PackageManifestStore;
  /** Verified jsDelivr package-root `+esm` responses by root URL; cleared when a build starts. */
  jsdelivrRootTransforms: Map<string, Promise<Uint8Array | undefined>>;
}

/** Creates the shared hook state for one `setup` call; registers no hooks itself. */
export function createCdnImportsContext(
  build: PluginBuild,
  resolvedOptions: ResolvedCdnImportsOptions,
): CdnImportsContext {
  const debugLog = (...args: any[]) => {
    if (resolvedOptions.debug) {
      // eslint-disable-next-line no-console
      console.debug("[CDNImports]", ...args);
    }
  };

  const externals = [
    ...(build.initialOptions.external || []),
    ...builtinModules,
    ...builtinModules.map((it) => `node:${it}`),
  ];

  const packageManifestStore = createPackageManifestStore(resolvedOptions.cdn);
  const jsdelivrRootTransforms = new Map<string, Promise<Uint8Array | undefined>>();

  return {
    resolvedOptions,
    build,
    externals,
    debugLog,
    packageManifestStore,
    jsdelivrRootTransforms,
  };
}
