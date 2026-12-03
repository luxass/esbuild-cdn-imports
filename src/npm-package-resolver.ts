import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { cdnProviders } from "./cdn-provider-registry";
import { getDeclaredDependency } from "./package-entries";
import { pinSatisfiesRequest, readDependencyRequest } from "./package-versions";
import { resolvePublishedPackage } from "./published-package-resolver";

/** Resolves an npm package to a `cdn-imports` URL; the caller has already applied version pins. */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: ReturnType<typeof parsePackage>,
  kind: OnResolveArgs["kind"],
): Promise<OnResolveResult> {
  // The configured provider decides first: it builds the package, selects the file itself,
  // or leaves the package to published-file resolution.
  const provider = cdnProviders[context.resolvedOptions.cdn];
  return (
    (await provider.resolveProviderPackage(context, parsed, kind)) ??
    resolvePublishedPackage(context, parsed, kind)
  );
}

/** Resolves a bare specifier inside a CDN module: a pin, then its own version, then the importer's declared range. */
export async function resolveBareCdnImport(
  context: CdnImportsContext,
  specifier: string,
  kind: OnResolveArgs["kind"],
  parent: CdnModuleData | undefined,
): Promise<OnResolveResult> {
  const { versions } = context.resolvedOptions;

  let parsed: ReturnType<typeof parsePackage>;
  try {
    parsed = parsePackage(specifier);
  } catch (error) {
    return { errors: [{ text: `Cannot resolve ${specifier}: ${String(error)}` }] };
  }

  // Every bare import takes the same path as an import in the user's files, so one package
  // and version always gets one module ID.
  const hasVersion = specifier !== parsed.name + (parsed.path ?? "");
  const declared =
    !hasVersion && parent?.manifest
      ? getDeclaredDependency(parent.manifest, parsed.name)
      : undefined;
  // An `npm:` alias range names the package that is really published.
  const request = declared && readDependencyRequest(parsed.name, declared.range);
  const pin = versions[parsed.name] || (request && versions[request.name]);
  if (request) parsed.name = request.name;

  let warnings: OnResolveResult["warnings"];
  if (pin && request && !declared.peer && !pinSatisfiesRequest(pin, request.version)) {
    // A dependency may need another major version than the app uses, as wrap-ansi@7 needs
    // ansi-styles@4. A peer dependency is different: it must be the app's own copy.
    parsed.version = request.version;
    warnings = context.warnOnce(
      `"versions" pins ${parsed.name} to ${pin}, but ${parent?.manifest?.name ?? "a package"} depends on ${parsed.name}@${request.version}. The bundle contains that version for it as well.`,
    );
  } else {
    parsed.version = pin || request?.version || parsed.version;
  }
  const result = await resolveNpmPackage(context, parsed, kind);
  return warnings ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
}
