import type { OnLoadResult, OnResolveResult } from "esbuild";

import { fetchCdnModule } from "./cdn-fetch";
import type {
  CdnImportsContext,
  CdnModuleData,
  PublishedFallbackRequest,
} from "./cdn-imports-context";
import { createCdnModuleLoadResult } from "./cdn-module-load-result";
import type { CdnBuildFailure, CdnProvider } from "./cdn-provider";
import { cdnProviders } from "./cdn-provider-registry";
import {
  isJavaScriptPackageRequest,
  recordPublishedFilesInPlaceOfBuild,
} from "./duplicate-package-report";
import {
  DISABLED_MODULE_CONTENTS,
  DISABLED_MODULE_NAMESPACE,
  resolvePublishedPackage,
} from "./published-package-resolver";

/** A CDN build that the CDN could not make, as the loader got it. */
export interface FailedCdnBuild {
  /** The provider that serves the build and read the failure from its response. */
  provider: CdnProvider;
  /** The module ID of the build, under which the published files are loaded in its place. */
  moduleId: string;
  /** The URL of the build after redirects. */
  responseUrl: URL;
  status: number;
  failure: CdnBuildFailure;
}

function describeFailedCdnBuild({
  provider,
  responseUrl,
  status,
  failure,
}: FailedCdnBuild): string {
  const reason = failure.reason === undefined ? "" : `: ${failure.reason}`;
  return `${provider.label} could not build ${responseUrl.href}${reason} (HTTP ${status})`;
}

/**
 * Writes the warning for a failed build that stays in the bundle: jsDelivr answers with status
 * 200 and a stub that throws when the bundle runs. This is the outcome with `mode: "cdn-build"`
 * and for a URL that a file names, where published files do not replace the build.
 */
export function warnBundledBuildFailureStub(
  provider: CdnProvider,
  responseUrl: URL,
  failure: CdnBuildFailure,
): string {
  // The stub throws when the bundle runs, so a build that succeeds must still say so.
  return `${provider.label} could not build ${responseUrl.href} as an ES module: ${failure.reason ?? "it gives no reason"}. The bundle contains ${provider.label}'s error stub. Set mode: "published" for this package in the "packages" option, or use another CDN for it.`;
}

function describeFallbackError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loads the published files of a package under the module ID of its CDN build, which the CDN
 * could not make. The `auto` mode chose the build, so the plugin may choose again: it resolves
 * the same request as published files, with the version that the request already has. Every
 * importer of the build shares the replacement, and its imports resolve against the URL of the
 * published file. The result has one warning for the module. When the published files cannot
 * be resolved or loaded either, it has one error that names both failures.
 */
export async function loadPublishedFilesInPlaceOfBuild(
  context: CdnImportsContext,
  failedBuild: FailedCdnBuild,
  fallback: PublishedFallbackRequest,
  importAttributes: Record<string, string> = {},
): Promise<OnLoadResult> {
  const { name, version, path, kind, importer } = fallback;
  const provider = cdnProviders[fallback.cdn];
  const failed = describeFailedCdnBuild(failedBuild);
  const packageId = `${name}@${version}${path ?? ""}`;
  const failBoth = (publishedFailure: string): OnLoadResult => ({
    errors: [
      {
        text: `A CDN build failed, and published files could not replace it. ${failed}. Published files of ${packageId}: ${publishedFailure}`,
      },
    ],
  });

  context.debugLog("Published files in place of a failed CDN build:", {
    build: failedBuild.moduleId,
    status: failedBuild.status,
    reason: failedBuild.failure.reason,
    package: packageId,
  });

  // The request was decided when it was resolved, so the `resolvePackage` hook is not asked
  // again, and the version is the one in the module ID of the build.
  let resolved: OnResolveResult;
  try {
    resolved = await resolvePublishedPackage(context, provider, { name, version, path }, kind);
  } catch (error) {
    return failBoth(describeFallbackError(error));
  }
  if (resolved.errors?.length) {
    return failBoth(resolved.errors.map(({ text }) => text).join(" "));
  }

  let replacement: OnLoadResult;
  let replacedBy: string;
  if (resolved.namespace === DISABLED_MODULE_NAMESPACE) {
    // The package's `browser` field maps its entry to `false`.
    replacement = { contents: DISABLED_MODULE_CONTENTS, loader: "js" };
    replacedBy = `an empty module, because the "browser" field of ${name} turns its entry off,`;
  } else if (resolved.namespace !== "cdn-imports" || resolved.external || !resolved.path) {
    // The `browser` field maps the entry to another package, and that import stays external.
    return failBoth(`the entry is the external import "${resolved.path ?? ""}".`);
  } else {
    const fileUrl = new URL(resolved.path);
    // A probe for an omitted extension has already downloaded the file that it found.
    let file = context.publishedFileProbe.takeFetchedFile(fileUrl.href);
    if (!file) {
      try {
        const response = await fetchCdnModule(context.cdnFetcher, fileUrl);
        if (!response.ok) {
          return failBoth(`failed to load ${response.responseUrl}: ${response.status}`);
        }
        file = response;
      } catch (error) {
        return failBoth(describeFallbackError(error));
      }
    }
    const owner = resolved.pluginData as CdnModuleData | undefined;
    replacement = createCdnModuleLoadResult(context, file, owner, importAttributes);
    // esbuild has no loader for the published file.
    if (replacement.errors?.length) {
      return failBoth(replacement.errors.map(({ text }) => text).join(" "));
    }
    replacedBy = file.responseUrl;
  }

  // The module holds published files now, so it counts as such where the bundle is checked
  // for one package in two modes.
  const modeMessages = isJavaScriptPackageRequest({ name, subpath: path ?? "", kind })
    ? recordPublishedFilesInPlaceOfBuild(context, { name, version }, failedBuild.moduleId, importer)
    : {};

  const warning = `Published files replaced a CDN build that failed. ${failed}. The bundle contains ${replacedBy} in its place. Each build makes the failed request again. To request the published files from the start, add packages: { ${JSON.stringify(name)}: { mode: "published" } } to the plugin options.`;
  return {
    ...replacement,
    warnings: [{ text: warning }, ...(resolved.warnings ?? []), ...(modeMessages.warnings ?? [])],
    ...(modeMessages.errors?.length ? { errors: modeMessages.errors } : {}),
  };
}
