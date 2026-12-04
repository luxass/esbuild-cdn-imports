import fc from "fast-check";
import { it } from "vitest";

import { readCdnFuzzSettings } from "./fuzz-settings";
import type { RawFaults, RawScenario, ResolverScenario, ScenarioBuild } from "./resolver-scenario";
import {
  describeFaults,
  describeScenario,
  materializeFaults,
  materializeScenario,
  resolverScenario,
  scenarioFaults,
  useFuzzWorkspace,
} from "./resolver-scenario";
import type { CdnFaults, SyntheticCdnServer } from "./synthetic-cdn";
import { noCdnFaults, useSyntheticCdn } from "./synthetic-cdn";

/** What one run of a property works with: a scenario, a directory with its files, and the CDN model. */
export interface PropertyRun {
  scenario: ResolverScenario;
  /** What goes wrong on the CDNs; nothing, unless the property asked for faults. */
  faults: CdnFaults;
  /** The directory that holds the files of the user; the lockfile goes there too. */
  directory: string;
  cdn: SyntheticCdnServer;
}

/** A failure of a property, with everything that a reader needs to see the case. */
export class PropertyFailure extends Error {}

/** Writes what was thrown for a failure message: the message of an error, or the value as JSON. */
export function describeThrown(thrown: unknown): string {
  // An error of a bundle that runs in its own context is no instance of this context's Error.
  if (typeof thrown === "object" && thrown !== null && "message" in thrown) {
    const name = "name" in thrown && typeof thrown.name === "string" ? thrown.name : "Error";
    return `${name}: ${typeof thrown.message === "string" ? thrown.message : ""}`;
  }
  return typeof thrown === "string" ? thrown : (JSON.stringify(thrown) ?? "undefined");
}

/** Describes a build for a failure message: its errors, its warnings, and the requests that it made. */
export function describeBuild(build: ScenarioBuild): string {
  const requests = build.requests.map(
    ({ status, url, followsRedirect }) =>
      `  ${status} ${url}${followsRedirect ? " (redirect)" : ""}`,
  );
  return [
    `Build ${build.ok ? "succeeded" : "failed"}.`,
    ...build.errors.map(({ text }) => `  error: ${text}`),
    ...build.warnings.map(({ text }) => `  warning: ${text}`),
    "Requests:",
    ...requests,
  ].join("\n");
}

/** Fails the property when `problems` is not empty, with the scenario and the builds in the message. */
export function failWith(
  problems: readonly string[],
  { scenario, faults }: Pick<PropertyRun, "scenario" | "faults">,
  ...builds: ScenarioBuild[]
): void {
  if (problems.length === 0) return;
  throw new PropertyFailure(
    [
      ...problems.map((problem) => `✗ ${problem}`),
      "",
      describeScenario(scenario),
      `CDN faults: ${describeFaults(faults)}`,
      "",
      ...builds.map(describeBuild),
    ].join("\n"),
  );
}

/** How a property narrows the generated scenarios, and whether its CDNs have faults. */
export interface PropertySettings {
  /** Changes the generated description to the scenarios that the property is about. */
  prepare?: (raw: RawScenario) => RawScenario;
  /** Selects the faults of the CDNs from the generated ones, or makes faults for the scenario; without it the CDNs have none. */
  faults?: (raw: RawFaults, scenario: ResolverScenario) => Partial<RawFaults> | CdnFaults;
}

const NO_FAULTS: RawFaults = {
  unreadableManifest: undefined,
  failedBuild: undefined,
  overloadedOnce: undefined,
};

function isCdnFaults(faults: Partial<RawFaults> | CdnFaults): faults is CdnFaults {
  return "failedBuilds" in faults;
}

/**
 * Starts the CDN model and a directory for one test file, and returns the function that
 * registers a property: a test that runs `check` for generated scenarios, 100 by default.
 * `CDN_FUZZ_RUNS`, `CDN_FUZZ_SEED`, and `CDN_FUZZ_PATH` set the budget and replay a failure, as
 * for the other fuzz tests.
 */
export function createPropertyRunner() {
  const cdn = useSyntheticCdn();
  const workspace = useFuzzWorkspace();
  const fuzzSettings = readCdnFuzzSettings();
  return function property(
    name: string,
    settings: PropertySettings,
    check: (run: PropertyRun) => Promise<void>,
  ): void {
    // A run makes up to six builds.
    it(name, { timeout: Math.max(180_000, fuzzSettings.numRuns * 2_000) }, async () => {
      await fc.assert(
        fc.asyncProperty(resolverScenario, scenarioFaults, async (rawScenario, rawFaults) => {
          const scenario = materializeScenario(settings.prepare?.(rawScenario) ?? rawScenario);
          const selected = settings.faults?.(rawFaults, scenario);
          let faults = noCdnFaults();
          if (selected) {
            faults = isCdnFaults(selected)
              ? selected
              : materializeFaults(scenario.registry, { ...NO_FAULTS, ...selected });
          }
          const directory = await workspace.create(scenario.files);
          try {
            await check({ scenario, faults, directory, cdn });
          } finally {
            await workspace.remove(directory);
          }
        }),
        fuzzSettings,
      );
    });
  };
}
