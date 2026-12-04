# Packed consumer tests

`pnpm test:packed` builds and packs this checkout. It installs the tarball and exact esbuild 0.25.5 into a new temporary project. The project does not install any of the CDN fixtures. It uses both the CommonJS and ESM entry points of the plugin.

## Run the matrix

Use Node 24.5 or later, Linux with Bubblewrap (`bwrap`) and unprivileged user namespaces, `sfw`, and a configured `HTTPS_PROXY`. Install the workspace first. The consumer install uses the existing pnpm store, offline, with install scripts disabled and a five-day minimum release age. If pnpm reports a missing cache entry, populate the store through your configured proxy and retry.

```sh
pnpm test:packed --list
pnpm test:packed --match preact
pnpm test:packed
```

The full run has 564 cases and takes about fifteen minutes. Use `--match` to run one library or one provider. It prints a temporary directory with the tarball, installed project, and JSON report for each case. Each report includes HTTP requests and statuses, CDN files that contributed to output, external imports, and build or runtime errors.

Runtime probes use dummy values. Bubblewrap runs Node in a separate network and mount namespace, without the host home, temporary files, or service socket directories. It passes an empty environment, mounts the test inputs read-only, and applies a timeout. Browser probes use a small set of browser globals, not a full browser. CSS and WASM probes inspect emitted files without executing them. No Worker or fixture server runs.

## What the cases distinguish

| Package shape                               | Examples                                                                                      | What the probes check                                                                                                                                                                                                                                                      |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library that must load once                 | Preact and `preact/hooks`                                                                     | Render twice; compare bare imports with the exact core URL the hooks transform uses.                                                                                                                                                                                       |
| Transformed and raw modules                 | Zod, Vue reactivity, `dequal/lite`                                                            | Run the same imports on three providers; also check esm.sh query options.                                                                                                                                                                                                  |
| CommonJS with transitive dependencies       | `debug`, Chalk, `mime-types`, `lodash/get`                                                    | Test Node ESM and CJS, legacy `main` and index paths, JSON, explicit file controls, and Node built-in `require()` with and without a banner.                                                                                                                               |
| Package exports                             | React DOM, Nano ID, Font Awesome                                                              | Browser, Node, custom conditions, import vs. require, wildcard subpaths, and private exports.                                                                                                                                                                              |
| Browser mappings                            | `debug`, `picocolors`, `object-inspect`                                                       | Check string entry, object replacements, and `false` exclusions. Check runtime as well as which file enters the bundle.                                                                                                                                                    |
| Explicit remote assets                      | JSON, TS, TSX, `.mjs`, `.cjs`, CSS, WASM                                                      | Inspect loaders, generated code, and asset bytes. Compare esbuild's extension map with the plugin's explicit loader.                                                                                                                                                       |
| Provider transform and raw path failures    | Agents, MCP SDK, OpenTelemetry                                                                | Use small probes alongside the original full Agents fixtures.                                                                                                                                                                                                              |
| One instance shared by an app and a library | Preact with `@preact/signals`, React with `react-dom`, Vue with `@vue/reactivity`             | Run behaviour that breaks with two copies; assert one module ID for the shared core.                                                                                                                                                                                       |
| Popular browser libraries                   | 28 libraries, among them zustand, swr, lit, axios, rxjs, d3-scale, three, and readable-stream | Run each on esm.sh, jsDelivr `+esm`, raw jsDelivr, and raw UNPKG with the same probe; assert that no file comes from another version of a pinned package.                                                                                                                  |
| Popular Node libraries                      | 43 groups, among them semver, ajv, graphql, node-fetch, yaml, chalk 5, and fp-ts, and Vue     | Run each on the published files of jsDelivr, UNPKG, and esm.sh, as CommonJS and as ESM; each matches a local esbuild build of the same pins.                                                                                                                               |
| The `mode`, `build`, and `packages` options | debug, object-inspect, Preact, React, minimist, Vue, and spdx-license-ids                     | Published files on esm.sh (`?raw`). Auto mode on jsDelivr and esm.sh for a browser build and a Node build. `require()` in a browser build. The target and conditions that esm.sh gets from esbuild. The limits of esm.sh's builds for Node. One package with its own mode. |
| Builds from esm.unpkg.com                   | Preact, React with zustand, swr, and jotai, rxjs, and each `build` option                     | Assert one module for a package that the app and a build both import, with pins, tags, ranges, and each option. Controls import the provider's own URLs.                                                                                                                   |

The provider key of a case selects the plugin options in `cases.mjs`:

| Key             | Plugin options                           |
| --------------- | ---------------------------------------- |
| `esm`           | `{ cdn: "esm" }`                         |
| `esm-build`     | `{ cdn: "esm", mode: "cdn-build" }`      |
| `esm-published` | `{ cdn: "esm", mode: "published" }`      |
| `jsdelivr-auto` | `{ cdn: "jsdelivr" }`                    |
| `jsdelivr-esm`  | `{ cdn: "jsdelivr", mode: "cdn-build" }` |
| `jsdelivr-raw`  | `{ cdn: "jsdelivr", mode: "published" }` |
| `unpkg-raw`     | `{ cdn: "unpkg" }`                       |
| `unpkg-esm`     | `{ cdn: "unpkg", mode: "cdn-build" }`    |

A case with `esbuildLimitation`, `providerLimitation`, or `pluginLimitation` reports `known-limitation` when the build or the bundle fails with that exact error, and fails if the error changes or goes away. An esbuild limitation has a control case next to it that shows the documented fix. A provider limitation is one that an import of the provider's own URL reproduces, so no resolver can avoid it. A plugin limitation is a documented limit of the plugin's own rules, and a case next to it shows the options that avoid it.

A case passes only if its checks pass. An expected export denial must match the specific error, not just any build failure. A known issue note does not turn a failure into a pass or skip the case. The command runs all selected cases before exiting nonzero on any failure. This matrix is opt-in and does not add a required live CI check.
