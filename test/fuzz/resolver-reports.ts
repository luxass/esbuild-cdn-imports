// Reads the reports and warnings of the plugin from the messages of a build, by the texts that
// the README shows for them.

const PACKAGE_NAME = String.raw`(?:@[^/@\s]+\/)?[^/@\s]+`;
const TWO_VERSIONS = new RegExp(
  String.raw`^Two versions of one package are in the bundle: (${PACKAGE_NAME})@(\S+), which .*?, and \1@(\S+), which `,
  "u",
);
const SUGGESTED_PIN = /add versions: \{ "([^"]+)": "([^"]+)" \} to the plugin options/u;
const TWO_MODES = new RegExp(
  String.raw`^Two modes of one package are in the bundle: (${PACKAGE_NAME})@(\S+) as a CDN build`,
  "u",
);
const TWO_BUILDS = new RegExp(
  String.raw`^Two builds of one package are in the bundle: (${PACKAGE_NAME})@(\S+) built`,
  "u",
);
const PIN_DOES_NOT_APPLY = new RegExp(
  String.raw`^"versions" pins (${PACKAGE_NAME}) to (\S+), but `,
  "u",
);

/** One report of a package that is in the bundle twice, as the `duplicates` option controls it. */
export interface DuplicateReport {
  /**
   * `versions`, `modes`, and `builds` are the three reports of the README. `pin` is the warning
   * that a `versions` pin does not apply to a request, which the README counts as the report
   * of two versions.
   */
  kind: "versions" | "modes" | "builds" | "pin";
  /** The package that the report names. */
  name: string;
  /** The versions that the report names: two for `versions`, one for `modes` and `builds`, none for `pin`. */
  versions: string[];
  /** For `versions`: the version of the pin that the report suggests. */
  suggestedPin?: string;
  text: string;
}

/** Reads one message as a duplicates report; `undefined` for any other message. */
export function readDuplicateReport(text: string): DuplicateReport | undefined {
  const versions = TWO_VERSIONS.exec(text);
  if (versions) {
    const [, name = "", first = "", second = ""] = versions;
    const pin = SUGGESTED_PIN.exec(text);
    return {
      kind: "versions",
      name,
      // The text has a comma after each version.
      versions: [first.replace(/,$/u, ""), second.replace(/,$/u, "")],
      suggestedPin: pin?.[1] === name ? pin[2] : undefined,
      text,
    };
  }
  const modes = TWO_MODES.exec(text);
  if (modes) return { kind: "modes", name: modes[1] ?? "", versions: [modes[2] ?? ""], text };
  const builds = TWO_BUILDS.exec(text);
  if (builds) return { kind: "builds", name: builds[1] ?? "", versions: [builds[2] ?? ""], text };
  const pin = PIN_DOES_NOT_APPLY.exec(text);
  if (pin) return { kind: "pin", name: pin[1] ?? "", versions: [], text };
  return undefined;
}

/** Reads the duplicates reports among the messages of a build. */
export function readDuplicateReports(messages: ReadonlyArray<{ text: string }>): DuplicateReport[] {
  return messages.flatMap(({ text }) => readDuplicateReport(text) ?? []);
}

// The warnings that the README documents besides the duplicates reports.
const DOCUMENTED_WARNINGS = [
  // A CDN gave no exact version for a tag or range.
  // A range can hold spaces, as in `^1.0.0 || ^2.0.0`.
  /^Could not read the exact version of .+ from /u,
  /^Could not read package\.json of .+ \(/u,
  // A CDN build failed.
  /^Published files replaced a CDN build that failed\. /u,
  / could not build \S+ as an ES module: /u,
];

/** Reports whether a warning is one that the README documents: a duplicates report, an unreadable version, or a failed build. */
export function isDocumentedWarning(text: string): boolean {
  return (
    readDuplicateReport(text) !== undefined ||
    DOCUMENTED_WARNINGS.some((pattern) => pattern.test(text))
  );
}
