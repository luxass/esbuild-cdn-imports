import { builtinModules } from "node:module";

import type { PluginBuild } from "esbuild";

import type { CdnPackageManifest } from "./package-entries";
import type { PackageManifestStore } from "./package-manifest-store";
import { createPackageManifestStore } from "./package-manifest-store";
import type { ResolvedCdnImportsOptions } from "./plugin-options";
import type { RawFileProbe } from "./raw-file-probe";
import { createRawFileProbe } from "./raw-file-probe";

/** The `pluginData` that resolve and load hooks pass along with a `cdn-imports` module. */
export interface CdnModuleData {
  packageUrl?: string;
  raw?: boolean;
  manifest?: CdnPackageManifest;
  /** Root URL, ending in `/`, of the raw npm package that owns the module and its `manifest`. */
  packageRootUrl?: string;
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
  rawFileProbe: RawFileProbe;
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
  // A file type the user gave a loader is a real extension, not a dotted module name.
  const rawFileProbe = createRawFileProbe(Object.keys(build.initialOptions.loader ?? {}));

  return {
    resolvedOptions,
    build,
    externals,
    debugLog,
    packageManifestStore,
    rawFileProbe,
  };
}
