import { builtinModules } from "node:module";

import type { OnResolveArgs, OnResolveResult } from "esbuild";

import type { CdnImportsContext, CdnModuleData } from "./cdn-imports-context";
import { findCdnProviderByUrl } from "./cdn-provider-registry";
import {
  findCdnBuildModuleRequester,
  isJavaScriptPackageRequest,
  recordCdnBuildModule,
  recordJavaScriptPackageMode,
} from "./duplicate-package-report";
import { applyEsbuildAlias, isAliasedFilePath, readAliasedSubpath } from "./esbuild-alias";
import {
  isAbsoluteUrlToken,
  isExternalImport,
  isRuntimeSchemeImport,
  URL_RE,
  warnRuntimeSchemeImport,
  describeUnsafePackageRequest,
} from "./import-specifier";
import { resolveBuiltPackageUrlImport } from "./npm-package-resolver";
import {
  findBrowserModuleReplacement,
  getDeclaredDependency,
  PackageExportError,
  selectPackageImport,
  resolvePackageFileUrl,
} from "./package-entries";
import { describeCdnModuleImporter } from "./package-importer";
import { recordPackageVersionOfBuildFile } from "./package-version-resolver";
import { isExactNpmVersion } from "./package-versions";
import type { PackageResolveMessages } from "./plugin-messages";
import { addPackageResolveMessages, hasPackageResolveErrors } from "./plugin-messages";
import {
  isBrowserBuild,
  resolveDisabledModule,
  resolvePublishedModuleUrl,
} from "./published-package-resolver";
import { resolveSourceImport } from "./source-import-resolver";

/**
 * Records a file that a CDN build names by path, for the reports of a package that is in the
 * bundle twice. The path is used as written and is no package request, so no other step knows
 * the file. Two things can make it a second copy:
 * - It has another version of another package, as when esm.sh's build of `react-dom@19.0.0`
 *   names `/react@19.0.0/es2022/react.mjs` and the app has React 19.1.0.
 * - It comes from another build, as when the Node build of `react-dom` names
 *   `/react@19.1.0/node/react.mjs` and the app has `/react@19.1.0/es2022/react.mjs`.
 * `importer.moduleId` is the ID of the importing module, by which its own requester is known.
 */
function recordFileThatCdnBuildNames(
  context: CdnImportsContext,
  url: URL,
  kind: OnResolveArgs["kind"],
  importer: { responseUrl: string; moduleId: string },
): PackageResolveMessages[] {
  const filePackage = findCdnProviderByUrl(url)?.readModulePackage(url);
  if (!filePackage) return [];
  const importerUrl = new URL(importer.responseUrl);
  const importerPackage = findCdnProviderByUrl(importerUrl)?.readModulePackage(importerUrl);
  const namedByOtherPackage = importerPackage?.name !== filePackage.name;
  const importingModule = describeCdnModuleImporter(
    { responseUrl: importer.responseUrl },
    "cdn-build-url",
    importer.responseUrl,
  );

  // A file of the importing package itself came with the request for that package: it has the
  // version of that request, and the one who asked for the importing module asked for it too.
  const versionMessages =
    namedByOtherPackage && isExactNpmVersion(filePackage.version)
      ? recordPackageVersionOfBuildFile(
          context,
          filePackage.name,
          filePackage.version,
          importingModule,
        )
      : {};
  const requester = namedByOtherPackage
    ? importingModule
    : (findCdnBuildModuleRequester(context, importer.moduleId) ?? importingModule);
  const buildMessages = recordCdnBuildModule(context, { url, requester, namedByOtherPackage });
  // The file is a CDN build of its package in the bundle, although no request asked for it. When
  // published files of the same version are in the bundle too, it holds the package twice.
  const modeRequest = { name: filePackage.name, subpath: url.pathname, kind };
  const modeMessages =
    namedByOtherPackage &&
    isExactNpmVersion(filePackage.version) &&
    findCdnProviderByUrl(url)?.isBuiltModuleUrl(url) === true &&
    isJavaScriptPackageRequest(modeRequest)
      ? recordJavaScriptPackageMode(
          context,
          { ...modeRequest, version: filePackage.version, buildModuleId: url.href },
          importingModule,
          importerPackage?.name,
        )
      : {};
  return [versionMessages, buildMessages, modeMessages];
}

/** Uses a file URL of a CDN build as written, with the reports that the file brings. */
function resolveBuildFileAsWritten(
  context: CdnImportsContext,
  url: URL,
  kind: OnResolveArgs["kind"],
  importer: { responseUrl: string; moduleId: string },
): OnResolveResult {
  const messages = recordFileThatCdnBuildNames(context, url, kind, importer);
  // With duplicates: "error" a report fails the build, so the second copy is not requested.
  if (hasPackageResolveErrors(...messages)) return addPackageResolveMessages({}, ...messages);
  return addPackageResolveMessages({ path: url.href, namespace: "cdn-imports" }, ...messages);
}

/**
 * Resolves a URL that a provider's build names: a package by that package's own plan, anything
 * else as written. A package that esbuild's `alias` option replaces is resolved as its target,
 * like a bare import of the package.
 */
function resolveBuiltModuleUrlImport(
  context: CdnImportsContext,
  url: URL,
  args: OnResolveArgs,
  importer: { responseUrl: string; moduleId: string },
): OnResolveResult | null | undefined | Promise<OnResolveResult | null | undefined> {
  const named = findCdnProviderByUrl(url)?.readBuiltPackageUrl(url, args.path);
  if (named) {
    const { alias } = context.build.initialOptions;
    const importPath = named.name + named.subpath;
    const aliasTarget = applyEsbuildAlias(alias, importPath);
    if (aliasTarget !== undefined) {
      return resolveAliasedCdnModuleImport(context, args, importPath, aliasTarget);
    }
    return resolveBuiltPackageUrlImport(context, named, args.kind, importer.responseUrl);
  }
  // A build output path, a published file, or a runtime substitute is a final URL. The path
  // stays as written, also when it brings a second copy of a package into the bundle.
  return resolveBuildFileAsWritten(context, url, args.kind, importer);
}

// A path that CSS reads as a relative URL although it does not start with "./": it has no
// scheme, and it is no absolute path, no "#fragment", and no path that starts with a dot.
const STYLESHEET_RELATIVE_PATH = /^(?![a-z][a-z\d+.-]*:|[/#.])/iu;

function isStylesheetImport(kind: OnResolveArgs["kind"]): boolean {
  return kind === "import-rule" || kind === "url-token";
}

/** Reads the package name that a path would have as a bare import: `fonts` for `fonts/a.woff2`. */
function readLeadingPackageName(path: string): string {
  const [first = "", second] = path.split(/[/?#]/u, 2);
  return first.startsWith("@") && second ? `${first}/${second}` : first;
}

/**
 * Resolves a path such as `fonts/a.woff2` or `base.css` in a stylesheet from a CDN as a
 * relative URL, which it is in CSS. esbuild does the same for a stylesheet on disk: it tries
 * the relative file first, and a package of that name only when no such file exists.
 *
 * `undefined` leaves the path to the package rules. That is the answer when the importing
 * package declares a dependency of that name, with no request, and when the CDN has no such
 * file. The request for the file is the one of the loader, which reuses the response.
 */
async function resolveStylesheetRelativePath(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | undefined> {
  if (!isStylesheetImport(args.kind) || !STYLESHEET_RELATIVE_PATH.test(args.path)) {
    return undefined;
  }
  const parent = args.pluginData as CdnModuleData | undefined;
  const packageName = readLeadingPackageName(args.path);
  if (parent?.manifest && getDeclaredDependency(parent.manifest, packageName)) return undefined;

  const relative = await resolveCdnModuleImport(context, { ...args, path: `./${args.path}` });
  if (!relative?.path || relative.namespace !== "cdn-imports") return undefined;
  // A fragment, as in "font.svg#icons", is never sent to a server.
  const file = new URL(relative.path);
  file.hash = "";
  const found = await context.publishedFileProbe.findExistingFile(file);
  if (found === undefined) return undefined;
  context.debugLog("Resolved a stylesheet path as a relative URL:", {
    path: args.path,
    file: relative.path,
  });
  return relative;
}

/** Resolves an import found inside a downloaded module against that module's URL or package. */
export async function resolveCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
): Promise<OnResolveResult | null | undefined> {
  const { resolvedOptions, build, externals, debugLog } = context;

  debugLog("Intercepted import from CDN:", args);

  // esbuild's `alias` option replaces one package with another in every file of the build.
  // esbuild applies it after the plugins, so the plugin applies it to this import itself. As in
  // esbuild, the alias comes first, and the `external` option then applies to the target. A key
  // of `alias` is a package name, so it matches no URL and no relative path.
  const aliasTarget = applyEsbuildAlias(build.initialOptions.alias, args.path);
  if (aliasTarget !== undefined) {
    debugLog("Applied esbuild's alias option:", { original: args.path, target: aliasTarget });
    return resolveAliasedCdnModuleImport(context, args, args.path, aliasTarget);
  }

  if (isExternalImport(args.path, build.initialOptions.external ?? [])) {
    return { external: true, path: args.path };
  }

  // A `url()` token of a stylesheet can name what is no file of a package. "url(#blur)" names
  // an element of the document. "url(https://host/a.png)" and "url(//host/a.png)" name a file
  // on a host, and esbuild keeps such a token in the output. All three stay as written.
  if (args.kind === "url-token" && (args.path.startsWith("#") || isAbsoluteUrlToken(args.path))) {
    return { external: true, path: args.path };
  }

  const parent = args.pluginData as CdnModuleData | undefined;
  // esm.unpkg.com builds import absolute URLs; esm.sh and jsDelivr builds import root-relative paths.
  const absolute = URL_RE.test(args.path);
  if (absolute || isCdnUrlPath(args.path)) {
    const importerUrl = parent?.responseUrl ?? args.importer;
    const url = absolute ? new URL(args.path) : resolveCdnUrlPath(args.path, importerUrl);
    // A provider's build names final URLs. Only published source omits extensions.
    const importer = new URL(importerUrl);
    if (findCdnProviderByUrl(importer)?.isBuiltModuleUrl(importer)) {
      // A relative path names a file of the same build. A root-relative path or an absolute
      // URL may name another package, which is requested like a bare import of it.
      const namesBuildFile = !absolute && !args.path.startsWith("/");
      const importingModule = { responseUrl: importerUrl, moduleId: args.importer };
      return namesBuildFile
        ? resolveBuildFileAsWritten(context, url, args.kind, importingModule)
        : resolveBuiltModuleUrlImport(context, url, args, importingModule);
    }
    if (absolute) return { path: url.href, namespace: "cdn-imports" };
    return resolvePublishedModuleUrl(context, url, args.kind, parent, args.path.startsWith("/"));
  }

  if (args.path.startsWith(".")) return null;

  const stylesheetFile = await resolveStylesheetRelativePath(context, args);
  if (stylesheetFile) return stylesheetFile;

  let specifier = args.path;
  const owner = parent?.manifest && parent.packageRootUrl ? parent : undefined;

  // "#name" is private to the importing package and resolves through its imports field.
  if (specifier.startsWith("#")) {
    if (!owner?.manifest || !owner.packageRootUrl) {
      // The importer was imported by URL, or its package has no exact version: a CDN gave no
      // `package.json`, or one without a version, for the tag or range of the request. The
      // error names the file, because the user cannot tell the package from the specifier.
      const importerUrl = parent?.responseUrl ?? args.importer;
      return {
        errors: [
          {
            text: `Cannot resolve ${specifier} in ${importerUrl}: its importer is not a file of an npm package whose "imports" field the plugin could read.`,
          },
        ],
      };
    }
    // A target of the `imports` field must be a file of the importing package.
    const fileOwner = { name: owner.manifest.name, packageRootUrl: owner.packageRootUrl };
    try {
      specifier = selectPackageImport(owner.manifest, specifier, args.kind, build.initialOptions);
    } catch (error) {
      if (!(error instanceof PackageExportError)) throw error;
      return { errors: [{ text: error.message }] };
    }
    if (specifier.startsWith("./")) {
      const url = resolvePackageFileUrl(specifier.slice(2), fileOwner, resolvedOptions.limits);
      return resolvePublishedModuleUrl(context, url, args.kind, owner, false);
    }
  }

  // A package's browser map can replace or remove a bare import, including a Node builtin.
  if (owner?.manifest && owner.packageRootUrl && isBrowserBuild(build)) {
    const replacement = findBrowserModuleReplacement(owner.manifest, specifier);
    if (replacement === false) return resolveDisabledModule(specifier);
    if (replacement && "file" in replacement) {
      const url = resolvePackageFileUrl(
        replacement.file,
        { name: owner.manifest.name, packageRootUrl: owner.packageRootUrl },
        resolvedOptions.limits,
      );
      return resolvePublishedModuleUrl(context, url, args.kind, owner, false);
    }
    if (replacement) specifier = replacement.module;
  }

  if (!specifier.startsWith("node:") && isExternalImport(specifier, builtinModules)) {
    // npm has packages named like builtins (events, buffer, string_decoder). Node loads the
    // package for "events/". A browser has no builtins, so a name that the importer declares
    // or the user pins is the package.
    const packageName = specifier.split("/", 1)[0] ?? specifier;
    const namesPackage =
      resolvedOptions.versions[packageName] !== undefined ||
      (parent?.manifest !== undefined &&
        getDeclaredDependency(parent.manifest, packageName) !== undefined);
    if (!specifier.endsWith("/") && !(isBrowserBuild(build) && namesPackage)) {
      return { external: true, path: specifier };
    }
    specifier = specifier.replace(/\/$/u, "");
  } else if (isExternalImport(specifier, externals)) {
    return { external: true, path: specifier };
  }

  if (isRuntimeSchemeImport(specifier)) {
    // esbuild resolves data: URLs itself.
    if (specifier.startsWith("data:")) return null;
    return {
      external: true,
      path: specifier,
      warnings: [{ text: warnRuntimeSchemeImport(specifier) }],
    };
  }

  // With esbuild's `packages: "external"`, every package import stays in the output, also one
  // in a module that the user imports by URL. The plugin requests nothing for it.
  if (build.initialOptions.packages === "external") {
    return { external: true, path: specifier };
  }

  return context.resolveBareImport(
    specifier,
    args.kind,
    parent,
    parent?.responseUrl ?? args.importer,
  );
}

/**
 * Resolves the target of an alias for an import in a CDN module. esbuild resolves such a target
 * in the working directory and not beside the importer, so that the project selects the
 * version of the substitute. The plugin does the same: a package is requested like an import in
 * a file of the user, and a file path is left to esbuild.
 *
 * `importPath` is the import that the alias matched, as a bare specifier. The part of it behind
 * the alias key is text of a module from a CDN, and it goes behind the target as written. With
 * a `..` segment in it, a target such as `./shims/react` or `preact/compat` would name any file
 * that the build machine can read: esbuild resolves the result on disk, in the working
 * directory. So that part is checked like the subpath of a package request, and an unsafe one
 * is a build error on the import.
 */
async function resolveAliasedCdnModuleImport(
  context: CdnImportsContext,
  args: OnResolveArgs,
  importPath: string,
  target: string,
): Promise<OnResolveResult | null | undefined> {
  const { alias, absWorkingDir } = context.build.initialOptions;
  const subpath = readAliasedSubpath(alias, importPath) ?? "";
  const unsafe = describeUnsafePackageRequest(
    { name: importPath.slice(0, importPath.length - subpath.length), version: "latest", subpath },
    importPath,
  );
  if (unsafe !== undefined) return { errors: [{ text: unsafe }] };

  const resolveDir = absWorkingDir ?? process.cwd();
  if (isAliasedFilePath(target)) {
    return context.build.resolve(target, { kind: args.kind, resolveDir });
  }
  const sourceImport = {
    ...args,
    path: target,
    namespace: "file",
    resolveDir,
    pluginData: undefined,
  };
  return resolveSourceImport(context, sourceImport, { aliasApplied: true });
}

/** Tests whether a CDN import is a URL path rather than a bare npm specifier. */
export function isCdnUrlPath(specifier: string): boolean {
  return specifier.startsWith("/") || /^\.{1,2}(?:\/|$)/u.test(specifier);
}

/** Resolves a path against the response URL, or against the base that its provider gives for it. */
export function resolveCdnUrlPath(specifier: string, importer: string): URL {
  const responseUrl = new URL(importer);
  const base =
    findCdnProviderByUrl(responseUrl)?.readRelativeImportBase?.(responseUrl) ?? responseUrl;
  // whatwg-url requires ".//URL-impl.js". A file system ignores the doubled slash; a CDN does not.
  // "//host/path" is a protocol-relative URL and stays as written.
  const suffixStart = specifier.search(/[?#]/u);
  const path = suffixStart === -1 ? specifier : specifier.slice(0, suffixStart);
  const collapsed = specifier.startsWith("//")
    ? specifier
    : path.replace(/\/{2,}/gu, "/") + specifier.slice(path.length);
  return new URL(collapsed, base);
}
