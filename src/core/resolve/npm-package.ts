import type { CdnImportsContext, CdnModuleData, PublishedFallbackRequest } from "#core/context";
import { resolveSharedPackageCommonJsView } from "#core/load/commonjs-view";
import { addPackageResolveMessages, hasPackageResolveErrors } from "#core/messages";
import type { PackageResolveOverride } from "#core/options";
import { getDeclaredDependency } from "#core/packages/entries";
import type { PackageImporter, PackageRequestImporter } from "#core/packages/importer";
import { describeCdnModuleImporter } from "#core/packages/importer";
import type { BuiltPackageUrl } from "#core/providers/cdn";
import { cdnProviders } from "#core/providers/registry";
import {
  planCdnBuildThatImportGets,
  planPackageRequest,
  readConfiguredPackageSettings,
  askPackageResolveHook,
} from "#core/resolve/plan";
import { resolvePublishedPackage } from "#core/resolve/published-package";
import { isExternalImport, describeUnsafePackageRequest } from "#core/resolve/specifier";
import {
  isJavaScriptPackageRequest,
  isSharedPackage,
  markSharedPackage,
  recordCdnBuildModule,
  recordJavaScriptPackageMode,
  reportPackageVersionConflict,
} from "#core/versions/duplicates";
import { describeMissingFrozenLockfileEntry } from "#core/versions/lockfile";
import {
  isExactNpmVersion,
  pinSatisfiesRequest,
  readDependencyRequest,
} from "#core/versions/ranges";
import {
  findExactPackageVersion,
  findVersionInImporterDeclaredRange,
  resolvePackageVersion,
  warnUnresolvedPackageVersion,
} from "#core/versions/resolve";
import { parsePackage } from "cdn-resolve";
import type { OnResolveArgs, OnResolveResult } from "esbuild";

/** How a package request is written at its import: what the steps after the `resolvePackage` hook need besides the package and its importer. */
export interface WrittenPackageImport {
  /** The specifier that an external import keeps: the import as written, or the package name and subpath for a URL in a CDN build. */
  specifier: string;
  /**
   * The warning that a `versions` pin does not apply to this request, so that the bundle gets
   * a second version of the package. It names the cause, so it is the report of that second
   * version. It is written only when the hook leaves the version as it is.
   */
  pinConflict?: string;
  /**
   * Whether the requested version is the `versions` pin of the package. Set for a package URL
   * in a CDN build to which the pin applies: the version is then one that the user wrote, and
   * not the one that the CDN chose for the URL.
   */
  versionIsPin?: boolean;
}

/**
 * Resolves an npm package to a `cdn-imports` URL: the `resolvePackage` hook, then its exact
 * version, then the package's own plan. The caller has already applied the pin rules, so
 * `parsed.version` is what the request asks for: an exact version, a range, or a tag. This is
 * the one place that calls the hook, for each of the three kinds of request: an import in a
 * file of the user, a bare import in a CDN module, and a package URL in a CDN build.
 *
 * A `require()` gets published files, with one exception. When the package is shared, and an
 * `import` of the same package and subpath gets a CDN build, the `require()` gets a CommonJS
 * view of that build, so that the bundle holds one instance of the package.
 */
export async function resolveNpmPackage(
  context: CdnImportsContext,
  parsed: Pick<ReturnType<typeof parsePackage>, "name" | "version" | "path">,
  kind: OnResolveArgs["kind"],
  importer: PackageRequestImporter,
  written: WrittenPackageImport,
): Promise<OnResolveResult> {
  const { resolvedOptions } = context;
  // "pkg/" names the package itself. With the slash in it, the URL of a CDN build would be a
  // second module ID for the package.
  const subpath = parsed.path === "/" ? "" : (parsed.path ?? "");
  const request = { name: parsed.name, subpath, kind };

  // In front of the hook: the name that the hook is told is then the package that is requested.
  const unsafe = describeUnsafePackageRequest({ ...parsed, subpath }, written.specifier);
  if (unsafe !== undefined) return { errors: [{ text: unsafe }] };

  // The hook decides first, also for a request that the state of this build would answer: it
  // may send this importer to another version, CDN, or mode than the last one.
  let hookOverride: PackageResolveOverride | undefined;
  if (resolvedOptions.resolvePackage) {
    const answer = await askPackageResolveHook(
      resolvedOptions.resolvePackage,
      {
        name: parsed.name,
        version: parsed.version,
        subpath,
        kind,
        importer: importer.resolveRequestImporter,
      },
      readConfiguredPackageSettings(resolvedOptions, parsed.name),
    );
    if ("errors" in answer) return { errors: answer.errors };
    hookOverride = answer.override;
    if (hookOverride) {
      context.debugLog("Override from the resolvePackage hook:", {
        requested: `${parsed.name}@${parsed.version}${subpath}`,
        importer: importer.label,
        override: hookOverride,
      });
    }
  }
  // Neither answer is a package request any more: no version rule, no plan, and no report.
  if (hookOverride?.external) return { external: true, path: written.specifier };
  if (hookOverride?.url !== undefined) {
    // Normalised, so that this ID equals the one that an import of the same URL gets.
    return { path: new URL(hookOverride.url).href, namespace: "cdn-imports" };
  }

  const requested = hookOverride?.version ?? parsed.version;
  // A version from the hook goes into the same URLs.
  const unsafeOverride = describeUnsafePackageRequest(
    { name: parsed.name, version: requested, subpath },
    written.specifier,
  );
  if (unsafeOverride !== undefined) return { errors: [{ text: unsafeOverride }] };
  // The warning describes the version that the pin rules left. A version from the hook
  // replaces that one, so the warning would describe a request that is not made.
  const pinConflict =
    written.pinConflict !== undefined && hookOverride?.version === undefined
      ? reportPackageVersionConflict(context, parsed.name, written.pinConflict)
      : undefined;
  if (hasPackageResolveErrors(pinConflict)) return addPackageResolveMessages({}, pinConflict);

  const requestPlan = planPackageRequest(
    resolvedOptions,
    context.build.initialOptions,
    request,
    hookOverride,
  );
  // The CDN is the same for a require() and for an import of the package.
  const { provider } = requestPlan;

  // A package that a file of the user imports is shared: the app and a library must use one
  // instance of it. Known before the version, so that a request that waits behind this one sees it.
  const sharedMessages =
    importer.origin === "user-file" ? markSharedPackage(context, parsed.name) : undefined;

  // An exact version in a CDN build URL gives way to a version that the build already has,
  // because the CDN chose it. An exact version from the hook, or from a `versions` pin, is one
  // that the user wrote, so it is used as written, like the version of a bare import.
  const userWroteVersion = hookOverride?.version !== undefined || written.versionIsPin === true;
  const versionImporter: PackageImporter =
    userWroteVersion && importer.origin === "cdn-build-url"
      ? { ...importer, origin: "cdn-module" }
      : importer;

  // Every request gets its exact version before its module ID is written, on every CDN and in
  // both modes. A tag or range would be a second ID for the module that an exact URL names.
  const { version, unresolved, ...versionMessages } = await resolvePackageVersion(
    context,
    provider,
    { name: parsed.name, requested, importer: versionImporter },
  );
  // A frozen lockfile has no entry for this tag or range. The import fails, and nothing is
  // requested for it.
  const { frozenLockfile } = context.buildPackageVersions.versionLock;
  if (unresolved === "frozen-lockfile-entry-missing" && frozenLockfile) {
    const text = describeMissingFrozenLockfileEntry(frozenLockfile, parsed.name, version);
    return addPackageResolveMessages(
      { errors: [{ text }] },
      sharedMessages,
      versionMessages,
      pinConflict,
    );
  }

  // A require() of a shared package uses the CDN build that an import of the package gets, by
  // a CommonJS view of it. Published files would be a second instance beside that build. The
  // plan and the shared packages decide, not the requests that came before. A peer dependency
  // of the requiring package is always known here: the `package.json` that declares it was
  // read before a file of that package was loaded. Decided after the version, so that a
  // package that became shared while this request waited for the CDN counts too. A path that
  // is not JavaScript holds no state, so it keeps its published file.
  const viewedBuildPlan =
    isJavaScriptPackageRequest(request) && isSharedPackage(context, parsed.name)
      ? planCdnBuildThatImportGets(
          resolvedOptions,
          context.build.initialOptions,
          request,
          hookOverride,
        )
      : undefined;
  const { mode, modeChosenByAuto, build } = viewedBuildPlan ?? requestPlan;

  // Published-file resolution reads the same manifest. When that cannot be read, it reports
  // so itself, with what follows for the package's entry.
  const unresolvedMessages =
    unresolved && !(mode === "published" && unresolved === "manifest-unreadable")
      ? warnUnresolvedPackageVersion(context, provider, parsed.name, version)
      : undefined;
  // The build's URL is the module ID, because a provider's builds import each other by it.
  const buildModuleId =
    mode === "cdn-build"
      ? provider.buildPackageUrl(`${parsed.name}@${version}${subpath}`, build).href
      : undefined;
  const modeMessages = isJavaScriptPackageRequest(request)
    ? recordJavaScriptPackageMode(context, { ...request, version, buildModuleId }, importer)
    : undefined;

  // A build of esm.unpkg.com is a module with state. With two sets of build settings, as the
  // `resolvePackage` hook can give one package, the bundle holds it twice.
  const buildMessages =
    buildModuleId === undefined
      ? undefined
      : recordCdnBuildModule(context, {
          url: new URL(buildModuleId),
          requester: importer,
          namedByOtherPackage: false,
        });

  const messages = [
    sharedMessages,
    versionMessages,
    unresolvedMessages,
    modeMessages,
    buildMessages,
    pinConflict,
  ];
  // With duplicates: "error" a report fails the build, so the second copy is not requested.
  if (hasPackageResolveErrors(...messages)) return addPackageResolveMessages({}, ...messages);

  if (buildModuleId === undefined) {
    const result = await resolvePublishedPackage(context, provider, { ...parsed, version }, kind);
    return addPackageResolveMessages(result, ...messages);
  }
  // The `auto` mode chose the build, so the loader may choose again when the CDN cannot make
  // it: it resolves this request as published files. A `cdn-build` mode is a firm choice. The
  // module of a build serves every import of the package, so the replacement of a build that
  // a view asks for first is the published entry of an import too.
  const publishedFallback: PublishedFallbackRequest | undefined = modeChosenByAuto
    ? {
        cdn: provider.name,
        name: parsed.name,
        version,
        path: parsed.path,
        kind: viewedBuildPlan ? "import-statement" : kind,
        importer,
      }
    : undefined;
  if (viewedBuildPlan) {
    context.debugLog("CommonJS view of a CDN build for a require() of a shared package:", {
      requested: `${parsed.name}@${version}${subpath}`,
      importer: importer.label,
      build: buildModuleId,
    });
    return addPackageResolveMessages(
      resolveSharedPackageCommonJsView(buildModuleId, { publishedFallback }),
      ...messages,
    );
  }
  const result: OnResolveResult = {
    path: buildModuleId,
    namespace: "cdn-imports",
    ...(publishedFallback ? { pluginData: { publishedFallback } satisfies CdnModuleData } : {}),
  };
  return addPackageResolveMessages(result, ...messages);
}

/**
 * Finds the exact version that a `versions` pin means: the version that the app's own import of
 * the package gets, from the CDN that the options give the package. A pin that is a tag or a
 * range has the major version of that exact version, so it is compared with a range by that
 * version. An exact pin costs no request.
 */
async function findPinnedPackageVersion(
  context: CdnImportsContext,
  packageName: string,
  pin: string,
): Promise<string> {
  const { cdn } = readConfiguredPackageSettings(context.resolvedOptions, packageName);
  const pinned = await findExactPackageVersion(context, cdnProviders[cdn], packageName, pin, {
    origin: "user-file",
  });
  // A pin whose exact version the CDN does not give stays as written: nothing to compare.
  return pinned.version;
}

/**
 * Resolves a bare specifier inside a CDN module: a pin, then its own version, then the
 * importer's declared range. `importerUrl` is the URL of the module that holds the import, which
 * the `resolvePackage` hook is told.
 */
export async function resolveBareCdnImport(
  context: CdnImportsContext,
  specifier: string,
  kind: OnResolveArgs["kind"],
  parent: CdnModuleData | undefined,
  importerUrl: string,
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

  // A pin must not replace a declared range of another major version, as `^2.0.0` for `^1.0.0`.
  const pinnedVersion =
    pin && request && !declared.peer
      ? await findPinnedPackageVersion(context, request.name, pin)
      : undefined;
  let pinConflict: string | undefined;
  if (
    request &&
    pinnedVersion !== undefined &&
    !pinSatisfiesRequest(pinnedVersion, request.version)
  ) {
    // A dependency may need another major version than the app uses, as wrap-ansi@7 needs
    // ansi-styles@4. A peer dependency is different: it must be the app's own copy.
    parsed.version = request.version;
    pinConflict = `"versions" pins ${parsed.name} to ${pin}, but ${parent?.manifest?.name ?? "a package"} depends on ${parsed.name}@${request.version}. The bundle contains that version for it as well.`;
  } else {
    parsed.version = pin || request?.version || parsed.version;
  }
  // A CDN build has no manifest. A bare import in it is a dependency that `build.external` left
  // in place, so `build.deps` names its version, as it does for a URL in the build.
  if (!pin && !hasVersion && !parent?.manifest) {
    const { build } = readConfiguredPackageSettings(context.resolvedOptions, parsed.name);
    const dependency = build.deps?.find((entry) => entry.startsWith(`${parsed.name}@`));
    if (dependency) parsed.version = dependency.slice(parsed.name.length + 1);
  }
  const importer = describeCdnModuleImporter(parent, "cdn-module", importerUrl);
  return resolveNpmPackage(context, parsed, kind, importer, { specifier, pinConflict });
}

/**
 * Resolves a package that a URL in a CDN build names, like a bare import of that package: its
 * version, then its own plan. The version is a compatible `versions` pin, then the version that
 * `build.deps` names, then the version in the URL. An exact version there is the one that the
 * CDN chose when it made the build, so a version that the bundle already has on the same major
 * line replaces it. A pin, or a version in the bundle, on another major line replaces it when
 * the importing package declares a range that accepts that version.
 *
 * The `build.external` rule and the pin rules run here, in front of the `resolvePackage` hook:
 * the hook is told the version that they leave.
 */
export async function resolveBuiltPackageUrlImport(
  context: CdnImportsContext,
  named: BuiltPackageUrl,
  kind: OnResolveArgs["kind"],
  importerUrl: string,
): Promise<OnResolveResult> {
  const { resolvedOptions } = context;
  const { build } = readConfiguredPackageSettings(resolvedOptions, named.name);

  // A build may import a package by URL although `build.external` lists it: esm.unpkg.com
  // answers with a build that it cached for a request without that option.
  const bareSpecifier = named.name + named.subpath;
  const buildLeavesExternal = build.external === true || build.external?.includes(named.name);
  if (
    buildLeavesExternal &&
    isExternalImport(bareSpecifier, context.build.initialOptions.external ?? [])
  ) {
    return { external: true, path: bareSpecifier };
  }

  const dependency = build.deps?.find((entry) => entry.startsWith(`${named.name}@`));
  let version = dependency?.slice(named.name.length + 1) ?? named.requested;
  let pinConflict: string | undefined;
  let versionIsPin = false;
  const importer = describeCdnModuleImporter(
    { responseUrl: importerUrl },
    "cdn-build-url",
    importerUrl,
  );
  const pin = resolvedOptions.versions[named.name];
  // The URL already names the pin: the pin is the request, and no other version replaces it.
  if (pin && pin === version) versionIsPin = true;
  if (pin && pin !== version) {
    // A provider resolves a library's peer range on its own (react@>=18 becomes the latest
    // React). The user's pin must win there too, or the bundle gets a second copy. A range pin
    // is resolved as it is for the app's own import, so that it compares as an exact version.
    const pinned = await findPinnedPackageVersion(context, named.name, pin);
    const pinApplies =
      pinned === version ||
      pinSatisfiesRequest(pinned, version) ||
      // The CDN chose the exact version on another major line than the pin. The importing
      // package may still accept the pin: its declared range says so, and the URL does not.
      (isExactNpmVersion(version) &&
        (await findVersionInImporterDeclaredRange(context, importer, named.name, [pinned])) !==
          undefined);
    if (pinApplies) {
      // The pin as written: the request below resolves it like the pin of the app's own import,
      // so a version on the same major line that the build already has does not replace it.
      version = pin;
      versionIsPin = true;
    } else {
      pinConflict = `"versions" pins ${named.name} to ${pin}, but the CDN build of ${importer.label} imports ${named.name}@${version}. The bundle contains that version as well. To get one version, pin ${named.name} to a version that ${importer.label} accepts.`;
    }
  }

  return resolveNpmPackage(
    context,
    { name: named.name, version, path: named.subpath },
    kind,
    importer,
    // An external import of this request keeps the bare specifier, as the `build.external`
    // rule above does: a path such as "/npm/react@19.0.0/+esm" names nothing outside its CDN.
    { specifier: bareSpecifier, pinConflict, versionIsPin },
  );
}
