import { cdnProviders } from "./cdn-provider-registry";
import type {
  CdnName,
  DuplicatesReport,
  Options,
  PackageMode,
  PackageResolveOverride,
  PackageResolveRequest,
} from "./plugin-options";

const CDN_NAMES: readonly CdnName[] = ["esm", "jsdelivr", "unpkg"];
const PACKAGE_MODES: readonly PackageMode[] = ["auto", "cdn-build", "published"];
const DUPLICATES_REPORTS: readonly DuplicatesReport[] = ["warn", "error", "ignore"];

function listQuoted(values: readonly string[]): string {
  return values.map((value) => `"${value}"`).join(", ");
}

// `source` says where a value was written, such as `the "packages["react"].cdn" option`, or
// `the "cdn" field` of what the `resolvePackage` hook returned.
function validateCdnName(cdn: unknown, source: string): void {
  if (cdn === undefined || CDN_NAMES.includes(cdn as CdnName)) return;
  throw new Error(
    `Unknown CDN name in ${source}: ${JSON.stringify(cdn)}. Use one of ${listQuoted(CDN_NAMES)}.`,
  );
}

function validatePackageMode(mode: unknown, source: string): void {
  if (mode === undefined || PACKAGE_MODES.includes(mode as PackageMode)) return;
  throw new Error(
    `Unknown package mode in ${source}: ${JSON.stringify(mode)}. Use one of ${listQuoted(PACKAGE_MODES)}.`,
  );
}

// A misspelled value, such as "errors", would otherwise leave the default in place without a word.
function validateDuplicatesReport(duplicates: unknown): void {
  if (duplicates === undefined || DUPLICATES_REPORTS.includes(duplicates as DuplicatesReport)) {
    return;
  }
  throw new Error(
    `Unknown duplicates setting in the "duplicates" option: ${JSON.stringify(duplicates)}. Use one of ${listQuoted(DUPLICATES_REPORTS)}.`,
  );
}

// `null`, a number, or an empty path would otherwise turn the option off, or name the working
// directory, without a word.
function validateProjectPackageJsonOption(packageJson: unknown): void {
  if (packageJson === undefined || typeof packageJson === "boolean") return;
  if (typeof packageJson === "string" && packageJson !== "") return;
  throw new Error(
    `Unknown packageJson setting in the "packageJson" option: ${JSON.stringify(packageJson)}. Use true, false, or the path of a package.json file or of the directory that holds it.`,
  );
}

const LOCKFILE_OPTION_KEYS = ["path", "frozen"];

// A misspelled key, such as "freeze", would otherwise leave a CI build free to ask the CDNs, and
// an empty path would name the working directory.
function validateLockfileOption(lockfile: unknown): void {
  if (lockfile === undefined || typeof lockfile === "boolean") return;
  if (typeof lockfile === "string" && lockfile !== "") return;
  if (typeof lockfile !== "object" || lockfile === null || Array.isArray(lockfile)) {
    throw new Error(
      `Unknown lockfile setting in the "lockfile" option: ${JSON.stringify(lockfile)}. Use true, false, the path of the lockfile, or an object with "path" and "frozen".`,
    );
  }
  const unknownKey = Object.keys(lockfile).find((key) => !LOCKFILE_OPTION_KEYS.includes(key));
  if (unknownKey !== undefined) {
    throw new Error(
      `Unknown key in the "lockfile" option: ${JSON.stringify(unknownKey)}. Use ${listQuoted(LOCKFILE_OPTION_KEYS)}.`,
    );
  }
  const { path, frozen } = lockfile as { path?: unknown; frozen?: unknown };
  if (path !== undefined && (typeof path !== "string" || path === "")) {
    throw new Error(
      `Unknown path in the "lockfile.path" option: ${JSON.stringify(path)}. Use the path of the lockfile, such as "cdn-imports-lock.json".`,
    );
  }
  if (frozen !== undefined && typeof frozen !== "boolean") {
    throw new Error(
      `Unknown frozen setting in the "lockfile.frozen" option: ${JSON.stringify(frozen)}. Use true or false.`,
    );
  }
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
  if (bundle === undefined || ESM_SH_BUNDLE_MODES.includes(bundle as string)) return;
  throw new Error(
    `Unknown bundle setting in ${source}: ${JSON.stringify(bundle)}. Use one of ${listQuoted(ESM_SH_BUNDLE_MODES)}.`,
  );
}

// A string, as in `resolvePackage: "published"`, would otherwise fail at the first import, and a
// config that builds the option from a missing export would run with no hook.
function validatePackageResolveHookOption(resolvePackage: unknown): void {
  if (resolvePackage === undefined || typeof resolvePackage === "function") return;
  throw new Error(
    `Unknown resolvePackage setting in the "resolvePackage" option: ${JSON.stringify(resolvePackage)}. Use a function that takes a package request and returns an override, or nothing.`,
  );
}

const ABSOLUTE_HTTP_URL = /^https?:\/\//iu;

// JSON has no text for a function, a symbol, or a bigint.
function describeHookValue(value: unknown): string {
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
  if (typeof returned !== "object" || returned === null || Array.isArray(returned)) {
    throw new Error(
      `Unknown return value: ${describeHookValue(returned)}. Return an object such as { cdn: "jsdelivr" }, or nothing.`,
    );
  }
  const { version, cdn, mode, build, url, external } = returned as Record<string, unknown>;

  // A number, as in `version: 19`, would otherwise reach the version rule, which reads strings.
  if (version !== undefined && (typeof version !== "string" || version === "")) {
    throw new Error(
      `Unknown version in the "version" field: ${describeHookValue(version)}. Use an exact version, a range, or a tag, such as "19.1.0", "^19.0.0", or "latest".`,
    );
  }
  validateCdnName(cdn, 'the "cdn" field');
  validatePackageMode(mode, 'the "mode" field');
  if (
    build !== undefined &&
    (typeof build !== "object" || build === null || Array.isArray(build))
  ) {
    throw new Error(
      `Unknown build settings in the "build" field: ${describeHookValue(build)}. Use an object such as { dev: true }.`,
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
      `Unknown URL in the "url" field: ${describeHookValue(url)}. Use an absolute http: or https: URL, such as "https://example.com/react.js".`,
    );
  }
  if (external !== undefined && typeof external !== "boolean") {
    throw new Error(
      `Unknown external setting in the "external" field: ${describeHookValue(external)}. Use true or false.`,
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
  validateDuplicatesReport(options.duplicates);
  validateProjectPackageJsonOption(options.packageJson);
  validateLockfileOption(options.lockfile);
  validatePackageResolveHookOption(options.resolvePackage);
  const globalCdn = options.cdn ?? "esm";
  const globalTarget: unknown = options.build?.target;
  validateJsdelivrHasNoBuildOptions(globalCdn, options.build, 'the "build" option');
  validateCdnBuildTarget(globalCdn, globalTarget, 'the "build.target" option');
  validateCdnBuildBundle(options.build?.bundle, 'the "build.bundle" option');

  for (const [key, settings] of Object.entries(options.packages ?? {})) {
    const option = `packages[${JSON.stringify(key)}]`;
    validateCdnName(settings.cdn, `the "${option}.cdn" option`);
    validatePackageMode(settings.mode, `the "${option}.mode" option`);
    const packageCdn = settings.cdn ?? globalCdn;
    // Only where the user wrote `build`: a global `build` beside a jsDelivr package is ignored there.
    validateJsdelivrHasNoBuildOptions(packageCdn, settings.build, `the "${option}.build" option`);
    // A package on another CDN inherits the global target, which that CDN may not accept.
    validateCdnBuildBundle(settings.build?.bundle, `the "${option}.build.bundle" option`);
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
