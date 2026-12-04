# Provider fuzz tests

`pnpm test:fuzz` runs 700 generated graphs and 400 query cases. The graph modes are esm.sh auto mode, esm.sh builds, jsDelivr published files, jsDelivr `+esm`, jsDelivr auto mode, UNPKG published files, and esm.unpkg.com. A graph that the app loads with `require()` uses the same module as an `import`: a package that the app's own file requires is a shared package, so where an `import` gets a CDN build, the `require()` gets a CommonJS view of that build. Where an `import` gets published files, the `require()` gets them too. On esm.sh those files need the `?raw` mark on every request. The query modes cover CDN builds and published files for esm.sh and UNPKG. Each case runs through esbuild and the plugin. MSW checks every request. It makes no live CDN requests.

The graph generator varies exports, package identifiers, versions, redirects, module formats, dependency cycles, and query strings. The test runs each bundle and checks that every reachable module contributes exactly once. An unmatched request, unused route, or unresolved output import also fails the test.

The query generator varies aliases, dependency overrides, external lists, targets, conditions, and the mode. It checks that the `build` options affect the request for a CDN build but do not change URLs returned by the provider. It also checks that they do not reach a request for a published file.

For a longer run, set the number of cases per mode:

```fish
env CDN_FUZZ_RUNS=1000 CDN_FUZZ_SEED=20261202 pnpm test:fuzz
```

If a case fails, fast-check reports a seed, a path, and a smaller failing input. Replay that seed and path with the same provider:

```fish
env CDN_FUZZ_SEED=20261202 CDN_FUZZ_PATH='0:1' pnpm test:fuzz -t 'jsDelivr raw'
```

Use the values from the actual failure, not the example values above. These tests check the resolver, not the behavior of a live CDN. Use `pnpm test:live` to run the real package fixtures.

## Resolver property tests

The files `resolver-*.test.ts` test the resolution rules of the README: versions, modes, duplicates reports, the lockfile, the `resolvePackage` hook, and the fallback for a CDN build that fails. Each test is a property. It runs 100 generated scenarios by default. A scenario is a synthetic npm registry, the plugin options, the files of a project, and esbuild's options. Each build runs the real esbuild with the real plugin. `pnpm test:fuzz` runs these tests with the provider tests above. It takes about one minute.

| File                           | Contents                                                                                                                                                                                |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `synthetic-registry.ts`        | The generator of a registry: 3 to 10 packages with 1 to 5 versions each, dist-tags, manifests, and source files. It also holds a small model of how npm selects a file from a manifest. |
| `synthetic-cdn.ts`             | A model of esm.sh, jsDelivr, and UNPKG that serves one registry through MSW, and the list of requests that a build made.                                                                |
| `resolver-scenario.ts`         | The generator of options, user files, and CDN faults. It builds a scenario and runs the bundle.                                                                                         |
| `resolver-oracle.ts`           | What the README says a build must do. It shares no code with `src/`.                                                                                                                    |
| `resolver-reports.ts`          | Reads the duplicates reports and the other documented warnings from the messages of a build.                                                                                            |
| `resolver-harness.ts`          | Registers a property and writes the message of a failure.                                                                                                                               |
| `known-findings.ts`            | The open findings that the suite steps around.                                                                                                                                          |
| `resolver-regressions.test.ts` | One fixed test for each plugin bug that a property found, marked `it.fails`.                                                                                                            |

### The properties

| Test file                     | Property                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `resolver-values.test.ts`     | The bundle computes what the registry says.                                          |
|                               | No module ID holds a tag or a range.                                                 |
|                               | One package and subpath has one module ID for every importer.                        |
| `resolver-duplicates.test.ts` | One version per package unless requests conflict, and a report for a shared package. |
|                               | One version in two modes or from two builds is reported.                             |
|                               | `duplicates: "error"` fails exactly when `"warn"` warns, and `"ignore"` never warns. |
|                               | A pin wins for imports in user files.                                                |
| `resolver-stability.test.ts`  | Two builds of one scenario are equal, and a rebuild equals a fresh build.            |
|                               | The lockfile keeps the versions of a build.                                          |
| `resolver-modes.test.ts`      | The module ID of a package request has the shape that the mode table says.           |
|                               | A `require()` gets published files or the CommonJS view of a CDN build.              |
| `resolver-requests.test.ts`   | Requests are bounded and never unversioned.                                          |
|                               | A build succeeds or fails with an error that names a package or a URL.               |
| `resolver-fallback.test.ts`   | Published files replace a CDN build that fails in `auto` mode.                       |

Each module of the registry adds a number to the result of the bundle, and adds its label to a trace when it runs. The label names the package, the version, the file, and how the module was served. One file of each package version holds the state of the package. The bundle has one instance of a package for each module in the trace that holds that file. The oracle computes the sum, the trace, and the instances from the registry and from the metafile of the build.

The README lets the version of a package depend on which request comes first, and esbuild decides that order. The oracle therefore does not predict one version. It takes the version that the build gave each request, and searches for an order of the requests in which the README's rules give those versions. A property that compares two builds does so only when every order gives the same result.

### Run more cases, or replay a failure

`CDN_FUZZ_RUNS`, `CDN_FUZZ_SEED`, and `CDN_FUZZ_PATH` work as for the provider tests. A soak run of one file:

```fish
env CDN_FUZZ_RUNS=2000 CDN_FUZZ_SEED=20261203 pnpm exec vitest run test/fuzz/resolver-duplicates.test.ts
```

If a property fails, fast-check reports a seed and a path. The message of the failure shows the registry, the options, the files of the user, and the requests of each build. Replay the seed and the path with the name of the test:

```fish
env CDN_FUZZ_SEED=1831565813 CDN_FUZZ_PATH='86:4:3:3' pnpm exec vitest run test/fuzz/resolver-stability.test.ts -t 'the lockfile keeps'
```

A failure that depends on the order of requests does not fail on each replay. fast-check then cannot make the case small, and the path is long. Run the replay a few times.

### Open findings

A property that finds a plugin bug would fail on most runs and find nothing else. `known-findings.ts` lists each open finding, and the generator or the oracle steps around it. To see a finding again, turn its step off with `CDN_FUZZ_STRICT`. The value is a list of names with commas, or `all`:

```fish
env CDN_FUZZ_STRICT=range-pin-major pnpm exec vitest run test/fuzz/resolver-values.test.ts
```

Each plugin bug also has a fixed test in `resolver-regressions.test.ts` with the mark `it.fails`. When you fix a bug, that test passes, and vitest reports `Expect test to fail`. Then remove the mark, the entry in `known-findings.ts`, and each `stepsAround` call for it. The properties must pass with the step off.

### Where the CDN model is simpler than a CDN

The model reproduces what the plugin relies on. It leaves out the rest:

- **Versions.** `latest` is the highest stable version, and `next` is the highest version. A range means the highest version that satisfies it with npm's rules. The three CDNs give the same answer, and the answer does not change during a build. No answer is stale.
- **Graphs.** A package depends only on packages behind it in the registry, and a file only on files below it. So no graph has a cycle. The provider tests above cover cycles.
- **Builds.** A CDN build is one module. It holds the entry of the package, or of the subpath `/feature`, and every file that the entry imports by path. A real esm.sh build can have more than one file. The subpath does not import the file that holds the state of the package.
- **Build settings.** A build reads `target`, `conditions`, and `deps`. The model does not read `alias`, `external`, `dev`, or `bundle`. The `X-` segment of an esm.sh build path holds conditions and deps only.
- **Dependencies in an esm.sh build.** A flag of each dependency says whether esm.sh names it by a build file path. A real esm.sh decides that itself. A dependency that `deps` names is always a path.
- **Versions in a build.** jsDelivr and esm.unpkg.com write the version that was the newest when they made the build. The model gives each build a moment in the publication order of the registry. A release after that moment never changes a build.
- **esm.unpkg.com.** A package version has a stored build with no settings, or none. The model has no stored build with other settings than those of the request.
- **Failed builds.** A fault applies to every build of one package version. The stub of jsDelivr has one fixed text. Status 403 for a package that is too large is not modelled.
- **Missing files.** A 404 for a published file has no body. A real CDN writes a line of text there. The body of a response that MSW mocks never settles `cancel()`, which the plugin awaits when it searches for an omitted extension.
- **Redirects for an omitted extension.** esm.sh redirects `lodash@4.17.21/add?raw` to `add.js?raw`. The model answers 404, as for any file that is not published.
- **The `User-Agent` header.** A real esm.sh selects a build from it when the URL names no target. The model serves the `es2022` build, and a property fails for such a URL.
- **Files.** Every file is JavaScript, or a `package.json`. The model has no stylesheet, asset, TypeScript file, or Node builtin.
- **Manifests.** A manifest has one of 13 entry shapes. `exports` has no pattern with `*`, no array, and no `null`. A `browser` map replaces a file with a file. It does not turn a file off, and it does not name another package.
- **Options.** The generator sets `cdn`, `mode`, `build`, `versions`, `packages`, `duplicates`, `packageJson` as `true` or `false`, `lockfile`, and a `resolvePackage` hook that returns nothing, a version, or a mode. It does not set `exclude`, esbuild's `external`, a `packageJson` path, an `npm:` alias, or a hook that returns `cdn`, `build`, `url`, or `external`.
