import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { PropertyRun } from "./resolver-harness";
import { createPropertyRunner, failWith } from "./resolver-harness";
import type { BuildWalk } from "./resolver-oracle";
import {
  checkPackageVersions,
  explainVersionAnswers,
  findOrderIndependentOutcomes,
  hasOrderDependentCommonJsView,
  versionSatisfies,
  walkBuild,
} from "./resolver-oracle";
import type { ResolverScenario, ScenarioBuild } from "./resolver-scenario";
import {
  buildScenario,
  createPluginOptions,
  createScenarioContext,
  readCdnModuleIds,
  readLockfile,
} from "./resolver-scenario";
import type { CdnRequestRecord } from "./synthetic-cdn";
import {
  findVersion,
  isExactVersion,
  publishNextVersion,
  resolveRegistryVersion,
} from "./synthetic-registry";

const property = createPropertyRunner();

/** Walks a build that must succeed, and tests its versions against the version rule with the entries of a lockfile. */
function walkOf(
  run: PropertyRun,
  scenario: ResolverScenario,
  build: ScenarioBuild,
  lockfile: ReadonlyMap<string, string> = new Map(),
): BuildWalk {
  if (!build.ok || !build.metafile) {
    failWith(["the build failed, and nothing in the scenario is wrong"], run, build);
    throw new Error("unreachable");
  }
  const walk = walkBuild(scenario, build.metafile);
  failWith(walk.problems, { ...run, scenario }, build);
  failWith(checkPackageVersions(scenario, walk, lockfile), { ...run, scenario }, build);
  return walk;
}

/**
 * The requests of a build that two builds of one scenario must share. The `package.json` of an
 * exact version is left out: the answer to a tag or range is also the `package.json` of the
 * exact version, so the plugin requests that file only when a request for the exact version
 * comes before the request for the tag or range.
 */
function requestList(build: ScenarioBuild, records = build.requests): string {
  const urls = records
    .filter(({ kind, requested }) => !(kind === "manifest" && isExactVersion(requested ?? "")))
    .map(({ url }) => url)
    .sort();
  return urls.join("\n");
}

/**
 * The requests of a build that a rebuild of the same esbuild context makes again. The README's
 * `cache` option keeps an answer in memory when its request names an exact version and the
 * answer, after any redirects, has status 200. So a rebuild requests again each chain of
 * redirects that starts at a tag, a range, or no version, or that ends in another status.
 */
function requestsThatTheCacheCannotAnswer(build: ScenarioBuild): string {
  const followed = build.requests.filter(({ followsRedirect }) => followsRedirect);
  const repeated: CdnRequestRecord[] = [];
  for (const start of build.requests) {
    if (start.followsRedirect) continue;
    const chain = [start];
    let last = start;
    while (last.redirectedTo !== undefined) {
      const target = last.redirectedTo;
      const next = followed.find((record) => record.url === target && !chain.includes(record));
      if (!next) break;
      chain.push(next);
      last = next;
    }
    const kept =
      start.kind !== "unknown" && isExactVersion(start.requested ?? "") && last.status === 200;
    if (!kept) repeated.push(...chain);
  }
  return requestList(build, repeated);
}

// Property 7. Two builds with the same inputs give the same module IDs and make the same
// requests, and a rebuild of one esbuild context equals a fresh build, except that it requests
// only what the response cache could not keep. The README says that
// the version of a package can depend on which request comes first, and esbuild decides that
// order. So the builds are compared when the README's rules give the scenario one result in
// every order. In any case, each build must follow the version rule on its own.
property(
  "two builds of one scenario are equal, and a rebuild equals a fresh build",
  { prepare: (raw) => ({ ...raw, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    cdn.serve(scenario.registry);
    const first = await buildScenario(scenario, directory, cdn);
    const walk = walkOf(run, scenario, first);
    const second = await buildScenario(scenario, directory, cdn);
    const context = await createScenarioContext(scenario, directory, cdn);
    let third: ScenarioBuild;
    let fourth: ScenarioBuild;
    try {
      third = await context.rebuild();
      fourth = await context.rebuild();
    } finally {
      await context.dispose();
    }
    const others = [
      ["a second build", second],
      ["the first build of a context", third],
      ["a rebuild of that context", fourth],
    ] as const;
    for (const [, build] of others) walkOf(run, scenario, build);
    if (!findOrderIndependentOutcomes(scenario, walk, "requests")) return;
    if (hasOrderDependentCommonJsView(scenario, walk)) return;

    const problems: string[] = [];
    for (const [name, build] of others) {
      if (
        readCdnModuleIds(build.metafile).join("\n") !== readCdnModuleIds(first.metafile).join("\n")
      ) {
        problems.push(`${name} gives other module IDs than the first build`);
      }
      const expected =
        build === fourth ? requestsThatTheCacheCannotAnswer(first) : requestList(first);
      if (requestList(build) !== expected) {
        problems.push(`${name} makes other requests than the first build`);
      }
      if (build.warnings.length !== first.warnings.length) {
        problems.push(
          `${name} reports ${build.warnings.length} warnings, and the first build ${first.warnings.length}`,
        );
      }
    }
    failWith(problems, run, first, second, third, fourth);
  },
);

/** Tests each entry of a lockfile: an exact version that the registry has, and that the tag or range of the key means or allows. */
function checkLockfileEntries(
  scenario: ResolverScenario,
  lockfile: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = [];
  for (const [key, version] of lockfile) {
    const at = key.lastIndexOf("@");
    const [name, requested] = [key.slice(0, at), key.slice(at + 1)];
    const says = `the lockfile entry "${key}": "${version}"`;
    if (isExactVersion(requested)) problems.push(`${says} is for an exact version`);
    if (!findVersion(scenario.registry, name, version)) {
      problems.push(`${says} names a version that the registry does not have`);
    } else if (requested === "latest" || requested === "next") {
      if (resolveRegistryVersion(scenario.registry, name, requested) !== version) {
        problems.push(`${says} is not the version of the tag`);
      }
    } else if (!versionSatisfies(version, requested)) {
      problems.push(`${says} does not satisfy the range`);
    }
  }
  return problems;
}

function asksForTagOrRange(build: ScenarioBuild): string[] {
  return build.requests
    .filter(
      ({ kind, requested }) =>
        kind === "manifest" && requested !== undefined && !isExactVersion(requested),
    )
    .map(({ name, requested }) => `${name ?? ""}@${requested ?? ""}`);
}

// Property 8. The lockfile round trip of the README's `lockfile` section:
//
// 1. A build with `lockfile: true` writes the file when a tag or range got a version.
// 2. A second build asks no CDN for a tag or range that has an entry. When the rules give one
//    result in every order, it asks for no tag or range at all, gives the same module IDs, and
//    leaves the file as it is.
// 3. A build with `frozen: true` asks for no tag or range and does not write the file. It
//    passes when the second build gave the same module IDs.
// 4. After the registry publishes a newer version of a package, a build with the lockfile
//    still gives the old module IDs.
// 5. A build without the lockfile follows the version rule for the new registry.
property(
  "the lockfile keeps the versions of a build",
  { prepare: (raw) => ({ ...raw, duplicates: "warn" }) },
  async (run) => {
    const { scenario, directory, cdn } = run;
    const withLockfile = (changed: ResolverScenario, frozen = false) =>
      buildScenario(
        changed,
        directory,
        cdn,
        createPluginOptions(changed, { lockfile: frozen ? { frozen } : true }),
      );
    const lockfileText = () =>
      readFile(join(directory, "cdn-imports-lock.json"), "utf8").catch(() => "");
    const readEntries = async () => new Map(Object.entries((await readLockfile(directory)) ?? {}));
    const noLockfile = { ...run, scenario };

    // 1. The first build writes the file.
    cdn.serve(scenario.registry);
    const first = await withLockfile(scenario);
    const firstWalk = walkOf(run, scenario, first);
    const written = await readLockfile(directory);
    const firstEntries = await readEntries();
    const answers = explainVersionAnswers(scenario, firstWalk);
    if ((written !== undefined) !== answers.size > 0) {
      failWith(
        [
          `the build got a version for ${answers.size} tags and ranges, and ${written === undefined ? "wrote no lockfile" : "wrote a lockfile"}`,
        ],
        noLockfile,
        first,
      );
    }
    failWith(checkLockfileEntries(scenario, firstEntries), noLockfile, first);

    // 2. The second build reads it.
    // A require() whose view depends on the order can also change which requests a build makes.
    const sameInEveryOrder =
      findOrderIndependentOutcomes(scenario, firstWalk, "versions", firstEntries) !== undefined &&
      !hasOrderDependentCommonJsView(scenario, firstWalk);
    const second = await withLockfile(scenario);
    walkOf(run, scenario, second, firstEntries);
    const problems: string[] = [];
    for (const asked of asksForTagOrRange(second)) {
      if (firstEntries.has(asked))
        problems.push(`the second build asks a CDN for ${asked}, which has an entry`);
      else if (sameInEveryOrder) problems.push(`the second build asks a CDN for ${asked}`);
    }
    const firstIds = readCdnModuleIds(first.metafile).join("\n");
    if (sameInEveryOrder && readCdnModuleIds(second.metafile).join("\n") !== firstIds) {
      problems.push("the second build gives other module IDs than the first");
    }
    const secondEntries = await readEntries();
    for (const [key, version] of firstEntries) {
      if (secondEntries.get(key) !== version)
        problems.push(`the second build changed the entry ${key}`);
    }
    failWith(problems, noLockfile, first, second);
    failWith(checkLockfileEntries(scenario, secondEntries), noLockfile, first, second);

    // 3. A frozen lockfile.
    const textBeforeFrozen = await lockfileText();
    const frozen = await withLockfile(scenario, true);
    for (const asked of asksForTagOrRange(frozen))
      problems.push(`the frozen build asks a CDN for ${asked}`);
    if ((await lockfileText()) !== textBeforeFrozen)
      problems.push("the frozen build changed the lockfile");
    if (frozen.ok) walkOf(run, scenario, frozen, secondEntries);
    else {
      for (const { text } of frozen.errors) {
        const missing = /^Missing entry in the frozen lockfile: "([^"]+)" is not in /u.exec(
          text,
        )?.[1];
        if (missing === undefined)
          problems.push(`the frozen build fails with another error: ${text}`);
        else if (secondEntries.has(missing))
          problems.push(`the frozen build misses ${missing}, which has an entry`);
      }
      if (sameInEveryOrder)
        problems.push(
          "the frozen build fails, and the lockfile has every entry of the second build",
        );
    }
    failWith(problems, noLockfile, first, second, frozen);

    // 4. A newer version does not enter a build with the lockfile.
    const [firstImport] = scenario.imports;
    const newer: ResolverScenario = {
      ...scenario,
      registry: publishNextVersion(scenario.registry, firstImport?.name ?? ""),
    };
    cdn.serve(newer.registry);
    const afterRelease = await withLockfile(newer);
    walkOf(run, newer, afterRelease, secondEntries);
    for (const asked of asksForTagOrRange(afterRelease)) {
      if (secondEntries.has(asked))
        problems.push(`the build after a release asks a CDN for ${asked}, which has an entry`);
    }
    const stillSame =
      sameInEveryOrder &&
      findOrderIndependentOutcomes(newer, firstWalk, "versions", secondEntries) !== undefined;
    if (stillSame && readCdnModuleIds(afterRelease.metafile).join("\n") !== firstIds) {
      problems.push("after a release, the build with the lockfile gives other module IDs");
    }
    failWith(problems, { ...run, scenario: newer }, second, afterRelease);

    // 5. Without the lockfile, the build follows the rule for the registry as it is now.
    const fresh = await buildScenario(newer, directory, cdn);
    walkOf(run, newer, fresh);
  },
);
