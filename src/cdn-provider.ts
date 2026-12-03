import type { parsePackage, SupportedCDNS } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext } from "./cdn-imports-context";

/** The package that a URL in a provider's build names, such as `/npm/react@19.0.0/+esm`. */
export interface ProviderPackageUrl {
  name: string;
  /** The version, tag, or range in the URL, decoded. */
  requested: string;
  /** Returns the same URL for another version of the package. */
  withVersion: (version: string) => URL;
}

/** What the plugin must know about one CDN: when it builds a package, and how to read its URLs. */
export interface CdnProvider {
  /** The `cdn` option value that selects this provider. */
  readonly name: SupportedCDNS;
  /** Host names whose URLs this provider serves. */
  readonly hosts: readonly string[];
  /** Whether its builds name dependencies by exact version, so that a tag or range pin is resolved first. */
  readonly buildsNameExactVersions: boolean;
  /** Resolves a bare import that the provider builds or selects itself; `undefined` leaves it to published-file resolution. */
  resolveProviderPackage: (
    context: CdnImportsContext,
    parsed: ReturnType<typeof parsePackage>,
    kind: OnResolveArgs["kind"],
  ) => Promise<OnResolveResult | undefined>;
  /** Reports whether a response URL is the provider's own build, whose imports are final URLs to use as written. */
  isBuiltModuleUrl: (url: URL) => boolean;
  /** Reads the package that a URL in a build names; a build output path or a published file names none. */
  readBuiltPackageUrl: (url: URL) => ProviderPackageUrl | undefined;
  /** Returns how the plugin itself would request the package that an import in a build names, so that both are one module. */
  canonicalizeBuiltPackageUrl?: (
    context: CdnImportsContext,
    url: URL,
    specifier: string,
  ) => URL | { externalSpecifier: string };
  /** Returns a build warning when the response is a stub that the provider served, with HTTP 200, for a build it could not make. */
  readBuildFailureWarning?: (responseUrl: URL, contents: Uint8Array) => string | undefined;
  /** Returns the URL that relative imports of a response resolve against, when it is not the response URL. */
  readRelativeImportBase?: (responseUrl: URL) => URL | undefined;
  /** Resolves a root-relative path from the provider's own pages, such as jsDelivr's `/npm/pkg@1.0.0/+esm`, in the user's files. */
  resolveSourcePath?: (path: string) => string | undefined;
}
