// The findings of the resolver fuzz tests that are still open. A plugin bug is a case in which
// the plugin does not do what the README says. A README gap is a case in which the README
// does not say what the plugin must do. A property that ran into such a case would fail on
// most runs and find nothing else. So the generator or the oracle steps around each open
// finding, and one fixed test in `resolver-regressions.test.ts` keeps the smallest case of
// each plugin bug.
//
// `CDN_FUZZ_STRICT` turns the steps off, so that a property finds the case again:
//
//   env CDN_FUZZ_STRICT=order-gives-two-versions pnpm exec vitest run test/fuzz/resolver-duplicates.test.ts
//   env CDN_FUZZ_STRICT=all pnpm exec vitest run test/fuzz
//
// When a finding is closed, remove its entry here and every `stepsAround` call that names it.

/** One open finding: its class, and what the suite steps around. */
interface KnownFindingDescription {
  kind: "plugin bug" | "README gap";
  summary: string;
}

/** The open findings by name. */
export const KNOWN_FINDINGS = {
  "order-gives-two-versions": {
    kind: "README gap",
    summary:
      "The bundle can hold two versions of a package although one version suits every request for it: when the requests come in an unlucky order, or when no request brings that version into the build. The README says that the version can depend on the order, but not that the number of versions can.",
  },
  "prerelease-shares-range": {
    kind: "README gap",
    summary:
      "A range without a prerelease tag, such as `>=1.0.0`, shares a prerelease that the build already has, such as `2.0.0-beta.1`. npm says that such a version does not satisfy the range, and the README does not say which meaning it uses.",
  },
  "prerelease-pin-line": {
    kind: "README gap",
    summary:
      "A request for an exact prerelease, such as `2.0.0-beta.1`, does not allow a pin of `2.0.0`, although both have the major version 2. The README does not say on which major version a prerelease is.",
  },
} as const satisfies Record<string, KnownFindingDescription>;

/** The name of an open finding. */
export type KnownFinding = keyof typeof KNOWN_FINDINGS;

function readStrictFindings(): Set<string> {
  const names = (process.env.CDN_FUZZ_STRICT ?? "").split(",").filter(Boolean);
  for (const name of names) {
    if (name !== "all" && !Object.hasOwn(KNOWN_FINDINGS, name)) {
      throw new Error(
        `CDN_FUZZ_STRICT names "${name}", which is no open finding. Use "all" or one of: ${Object.keys(KNOWN_FINDINGS).join(", ")}`,
      );
    }
  }
  return new Set(names);
}

const strict = readStrictFindings();

/** Reports whether the suite steps around an open finding in this run; `CDN_FUZZ_STRICT` with its name, or with `all`, makes this false. */
export function stepsAround(finding: KnownFinding): boolean {
  return !strict.has("all") && !strict.has(finding);
}
