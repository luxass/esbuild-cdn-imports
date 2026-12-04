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
