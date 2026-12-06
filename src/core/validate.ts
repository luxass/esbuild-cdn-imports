import { checkOptionKeys, isJsonObject, listQuoted } from "#core/messages";
import type {
  CdnName,
  DuplicatesReport,
  Options,
  PackageMode,
  PackageResolveOverride,
  PackageResolveRequest,
} from "#core/options";
import { cdnProviders } from "#core/providers/registry";

const CDN_NAMES: readonly CdnName[] = ["esm", "jsdelivr", "unpkg"];
const PACKAGE_MODES: readonly PackageMode[] = ["auto", "cdn-build", "published"];
const DUPLICATES_REPORTS: readonly DuplicatesReport[] = ["warn", "error", "ignore"];

/**
 * Throws when a setting is not one of its values; `undefined` leaves the default. A misspelled
 * value, such as "errors", would otherwise leave the default in place without a word. `what`
 * names the setting, such as `CDN name`, and `source` says where it was written, such as
 * `the "packages["react"].cdn" option`, or `the "cdn" field` of what the hook returned.
 */
function validateOneOf(
  value: unknown,
  values: readonly string[],
  what: string,
  source: string,
): void {
  if (value === undefined || values.includes(value as string)) return;
  throw new Error(
    `Unknown ${what} in ${source}: ${JSON.stringify(value)}. Use one of ${listQuoted(values)}.`,
  );
}

function validateCdnName(cdn: unknown, source: string): void {
  validateOneOf(cdn, CDN_NAMES, "CDN name", source);
}

function validatePackageMode(mode: unknown, source: string): void {
  validateOneOf(mode, PACKAGE_MODES, "package mode", source);
}

function validateJsdelivrHasNoBuildOptions(cdn: unknown, build: unknown, source: string): void {
  if (cdn !== "jsdelivr" || build === undefined || build === null) return;
  // An empty object, as a config may build one, sets nothing.
  if (Object.values(build).every((value) => value === undefined)) return;
  throw new Error(
    `jsDelivr builds accept no options, but ${source} is set for a package on jsDelivr. Remove it, or set "cdn" to "esm" or "unpkg" there.`,
  );
}

// esm.sh ignores an unknown target without an error and selects the build from the User-Agent
// header, so the same options would give different bundles in different runtimes.
function validateCdnBuildTarget(cdn: CdnName, target: unknown, source: string): void {
  const provider = cdnProviders[cdn];
  if (target === undefined || !provider.buildTargets) return;
  if (typeof target === "string" && provider.buildTargets.includes(target.toLowerCase())) return;
  throw new Error(
    `Unknown build target in ${source}: ${JSON.stringify(target)}. ${provider.label} accepts ${listQuoted(provider.buildTargets)}.`,
  );
}

const ESM_SH_BUNDLE_MODES = ["bundle", "no-bundle"];

// Version 2 called the first value "bundle-deps". An unknown value would be sent to no one and
// change nothing, so the build would silently differ from what the option asks for.
function validateCdnBuildBundle(bundle: unknown, source: string): void {
  validateOneOf(bundle, ESM_SH_BUNDLE_MODES, "bundle setting", source);
}

const ABSOLUTE_HTTP_URL = /^https?:\/\//iu;

const OPTION_KEYS = [
  "cdn",
  "mode",
  "build",
  "versions",
  "packageJson",
  "lockfile",
  "packages",
  "resolvePackage",
  "duplicates",
  "exclude",
  "defaultLoader",
  "relativeImportsHandler",
  "debug",
  "network",
  "limits",
  "cache",
  // Removed in version 3; checked with a message that names the replacement.
  "useJsdelivrEsm",
  "cdnOptions",
];
const BUILD_KEYS = ["target", "conditions", "deps", "alias", "dev", "external", "bundle"];
const PACKAGE_SETTINGS_KEYS = ["cdn", "mode", "build"];

function rejectOption(option: string, value: unknown, use: string): never {
  throw new Error(
    `Unknown setting in the "${option}" option: ${describeValue(value)}. Use ${use}.`,
  );
}

const isStringList = (value: unknown) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

// A JavaScript caller can pass any value. A wrong type in `build` would change the CDN URL
// without a word, as dev: "false" does, and a misspelled key would be ignored.
function validateCdnBuildShape(build: unknown, option: string): void {
  if (build === undefined) return;
  if (!isJsonObject(build)) rejectOption(option, build, "an object such as { dev: true }");
  checkOptionKeys(option, build, BUILD_KEYS);
  const { conditions, deps, alias, dev, external } = build;
  if (conditions !== undefined && !isStringList(conditions)) {
    rejectOption(`${option}.conditions`, conditions, 'a list of names, such as ["worker"]');
  }
  if (deps !== undefined && !isStringList(deps)) {
    rejectOption(`${option}.deps`, deps, 'a list of packages, such as ["react@19.1.0"]');
  }
  if (external !== undefined && external !== true && !isStringList(external)) {
    rejectOption(`${option}.external`, external, 'true or a list of packages, such as ["react"]');
  }
  if (alias !== undefined && !(isJsonObject(alias) && isStringList(Object.values(alias)))) {
    rejectOption(`${option}.alias`, alias, 'an object such as { react: "preact/compat" }');
  }
  if (dev !== undefined && typeof dev !== "boolean")
    rejectOption(`${option}.dev`, dev, "true or false");
}

// JSON has no text for a function, a symbol, or a bigint.
function describeValue(value: unknown): string {
  const type = typeof value;
  return type === "function" || type === "symbol" || type === "bigint"
    ? `a ${type}`
    : JSON.stringify(value);
}

/**
 * Checks what the `resolvePackage` hook returned for one request, with the rules of the options,
 * and throws an error that names the field. `settings` are the settings of the package before
 * the hook: the returned `build` is checked against the CDN that the request ends on, and a
 * returned `cdn` against the `build.target` that the package keeps.
 */
export function validatePackageResolveOverride(
  returned: unknown,
  settings: PackageResolveRequest["settings"],
): PackageResolveOverride {
  if (!isJsonObject(returned)) {
    throw new Error(
      `Unknown return value: ${describeValue(returned)}. Return an object such as { cdn: "jsdelivr" }, or nothing.`,
    );
  }
  const { version, cdn, mode, build, url, external } = returned as Record<string, unknown>;

  // A number, as in `version: 19`, would otherwise reach the version rule, which reads strings.
  if (version !== undefined && (typeof version !== "string" || version === "")) {
    throw new Error(
      `Unknown version in the "version" field: ${describeValue(version)}. Use an exact version, a range, or a tag, such as "19.1.0", "^19.0.0", or "latest".`,
    );
  }
  validateCdnName(cdn, 'the "cdn" field');
  validatePackageMode(mode, 'the "mode" field');
  if (build !== undefined && !isJsonObject(build)) {
    throw new Error(
      `Unknown build settings in the "build" field: ${describeValue(build)}. Use an object such as { dev: true }.`,
    );
  }
  const requestCdn = (cdn as CdnName | undefined) ?? settings.cdn;
  const { target, bundle } = (build ?? {}) as Record<string, unknown>;
  validateJsdelivrHasNoBuildOptions(requestCdn, build, 'the "build" field');
  validateCdnBuildBundle(bundle, 'the "build.bundle" field');
  // A request that the hook sends to another CDN keeps the target of the options, which that
  // CDN may not accept. The options were checked for their own CDN when the plugin was created.
  if (target !== undefined) {
    validateCdnBuildTarget(requestCdn, target, 'the "build.target" field');
  } else if (cdn !== undefined) {
    validateCdnBuildTarget(
      requestCdn,
      settings.build.target,
      'the "build.target" option, which the "cdn" field inherits',
    );
  }

  // The plugin loads the URL as it loads a URL that a file imports, so it must name a host.
  if (
    url !== undefined &&
    (typeof url !== "string" || !ABSOLUTE_HTTP_URL.test(url) || !URL.canParse(url))
  ) {
    throw new Error(
      `Unknown URL in the "url" field: ${describeValue(url)}. Use an absolute http: or https: URL, such as "https://example.com/react.js".`,
    );
  }
  if (external !== undefined && typeof external !== "boolean") {
    throw new Error(
      `Unknown external setting in the "external" field: ${describeValue(external)}. Use true or false.`,
    );
  }
  // One import cannot be a module in the bundle and an import that stays outside it.
  if (url !== undefined && external === true) {
    throw new Error(
      'The "url" and "external" fields are both set. Return "url" to name the module, or external: true to leave the import in the bundle, not both.',
    );
  }
  return returned as PackageResolveOverride;
}

/** Rejects options that version 3 removed, unknown `cdn`, `mode`, `duplicates`, `packageJson`, `lockfile`, `resolvePackage`, and `build.target` values, and `build` on jsDelivr. */
export function validateCdnImportsOptions(options: Options | undefined): void {
  if (options === undefined) return;
  if (!isJsonObject(options as unknown)) {
    throw new Error(`Unknown options: ${describeValue(options)}. Pass an object, or nothing.`);
  }
  const unknownOption = Object.keys(options).find((key) => !OPTION_KEYS.includes(key));
  if (unknownOption !== undefined) {
    throw new Error(
      `Unknown option ${JSON.stringify(unknownOption)}. Use one of ${listQuoted(OPTION_KEYS.slice(0, -2))}.`,
    );
  }

  // A JavaScript caller, or a config written for version 2, can still pass the removed options.
  const removed = options as { useJsdelivrEsm?: unknown; cdnOptions?: unknown };
  if (removed.useJsdelivrEsm !== undefined) {
    throw new Error(
      'The "useJsdelivrEsm" option was removed in version 3. Use mode: "published" instead of useJsdelivrEsm: false, and mode: "cdn-build" or no "mode" instead of useJsdelivrEsm: true.',
    );
  }
  if (removed.cdnOptions !== undefined) {
    throw new Error(
      'The "cdnOptions" option was removed in version 3. Use "cdn" for the CDN, "build" for its build settings (deps, alias, dev, external, bundle, target, conditions), mode: "cdn-build" instead of esm: true, and mode: "published" instead of raw: true.',
    );
  }

  validateCdnName(options.cdn, 'the "cdn" option');
  validatePackageMode(options.mode, 'the "mode" option');
  validateOneOf(
    options.duplicates,
    DUPLICATES_REPORTS,
    "duplicates setting",
    'the "duplicates" option',
  );
  // A string, as in `resolvePackage: "published"`, would otherwise fail at the first import, and a
  // config that builds the option from a missing export would run with no hook.
  const resolvePackage: unknown = options.resolvePackage;
  if (resolvePackage !== undefined && typeof resolvePackage !== "function") {
    throw new Error(
      `Unknown resolvePackage setting in the "resolvePackage" option: ${describeValue(resolvePackage)}. Use a function that takes a package request and returns an override, or nothing.`,
    );
  }
  for (const [name, version] of Object.entries(options.versions ?? {})) {
    if (typeof version !== "string" || version === "") {
      rejectOption(
        `versions[${JSON.stringify(name)}]`,
        version,
        'a version, range, or tag, such as "19.1.0"',
      );
    }
  }
  if (options.exclude !== undefined && !isStringList(options.exclude)) {
    rejectOption("exclude", options.exclude, 'a list of packages, such as ["react"]');
  }
  const handler: unknown = options.relativeImportsHandler;
  if (handler !== undefined && typeof handler !== "function") {
    rejectOption("relativeImportsHandler", handler, "a function");
  }
  validateCdnBuildShape(options.build, "build");
  const globalCdn = options.cdn ?? "esm";
  const globalTarget: unknown = options.build?.target;
  validateJsdelivrHasNoBuildOptions(globalCdn, options.build, 'the "build" option');
  validateCdnBuildTarget(globalCdn, globalTarget, 'the "build.target" option');
  validateCdnBuildBundle(options.build?.bundle, 'the "build.bundle" option');

  for (const [key, settings] of Object.entries(options.packages ?? {})) {
    const option = `packages[${JSON.stringify(key)}]`;
    if (!isJsonObject(settings as unknown))
      rejectOption(option, settings, 'an object such as { mode: "published" }');
    checkOptionKeys(option, settings, PACKAGE_SETTINGS_KEYS);
    validateCdnBuildShape(settings.build, `${option}.build`);
    validateCdnName(settings.cdn, `the "${option}.cdn" option`);
    validatePackageMode(settings.mode, `the "${option}.mode" option`);
    const packageCdn = settings.cdn ?? globalCdn;
    // Only where the user wrote `build`: a global `build` beside a jsDelivr package is ignored there.
    validateJsdelivrHasNoBuildOptions(packageCdn, settings.build, `the "${option}.build" option`);
    validateCdnBuildBundle(settings.build?.bundle, `the "${option}.build.bundle" option`);
    // A package on another CDN inherits the global target, which that CDN may not accept.
    const packageTarget: unknown = settings.build?.target;
    validateCdnBuildTarget(
      packageCdn,
      packageTarget ?? globalTarget,
      packageTarget === undefined
        ? `the "build.target" option, which ${option} inherits`
        : `the "${option}.build.target" option`,
    );
  }
}
