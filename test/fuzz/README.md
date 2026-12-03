# Provider fuzz tests

`pnpm test:fuzz` runs 500 generated graphs and 400 query cases. The graph modes are esm.sh, jsDelivr raw, jsDelivr `+esm`, raw UNPKG, and esm.unpkg.com. The query modes cover transformed and raw requests for esm.sh and UNPKG. Each case runs through esbuild and the plugin. MSW checks every request. It makes no live CDN requests.

The graph generator varies exports, package identifiers, versions, redirects, module formats, dependency cycles, and query strings. The test runs each bundle and checks that every reachable module contributes exactly once. An unmatched request, unused route, or unresolved output import also fails the test.

The query generator varies aliases, dependency overrides, external lists, targets, conditions, and raw mode. It checks that the options affect the package request but do not change URLs returned by the provider.

For a longer run, set the number of cases per mode:

```fish
env CDN_FUZZ_RUNS=1000 CDN_FUZZ_SEED=20261202 pnpm test:fuzz
```

If a case fails, fast-check reports a seed, a path, and a smaller failing input. Replay that seed and path with the same provider:

```fish
env CDN_FUZZ_SEED=20261202 CDN_FUZZ_PATH='0:1' pnpm test:fuzz -t 'jsDelivr raw'
```

Use the values from the actual failure, not the example values above. These tests check the resolver, not the behavior of a live CDN. Use `pnpm test:live` to run the real package fixtures.
