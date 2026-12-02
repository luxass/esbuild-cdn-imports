const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

/** Tests for one published version, as opposed to a tag such as `latest` or a range such as `^1.2.0`. */
export function isExactNpmVersion(version: string): boolean {
  return EXACT_NPM_VERSION.test(version);
}
