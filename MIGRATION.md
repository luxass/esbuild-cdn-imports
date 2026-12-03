# Migrate from version 2 to version 3

Version 3 has one set of options for all CDNs. It removes `useJsdelivrEsm`, `cdnOptions`, and the exported type `CdnRequestOptions`. If you still pass a removed option, `CDNImports()` throws an error that names the replacement.

Two terms:

- A CDN build is an ES module that the CDN makes from the files of one package.
- Published files are the files that the package author published to npm.

The [README](./README.md#options) describes each option.

## Options

| Before                                                                                            | After                                                                           |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `useJsdelivrEsm: false`                                                                           | `mode: "published"`                                                             |
| `useJsdelivrEsm: true` (the old default)                                                          | `mode: "cdn-build"`, or leave `mode` unset for `auto`                           |
| `cdnOptions: { cdn: "esm", deps, alias, dev, external, bundle, esbuild: { target, conditions } }` | `cdn: "esm", build: { deps, alias, dev, external, bundle, target, conditions }` |
| `cdnOptions: { cdn: "esm", raw: true }`                                                           | `cdn: "esm", mode: "published"`                                                 |
| `cdnOptions: { cdn: "unpkg", esm: true \| { target, deps, alias, dev, external } }`               | `cdn: "unpkg", mode: "cdn-build", build: { ... }`                               |
| `cdnOptions: { cdn: "unpkg", conditions }` (UNPKG selects the published file)                     | Removed. Use `mode: "published"` and esbuild's `conditions`.                    |

### `useJsdelivrEsm: false`

```js
// Before
CDNImports({ cdn: "jsdelivr", useJsdelivrEsm: false });

// After
CDNImports({ cdn: "jsdelivr", mode: "published" });
```

### `useJsdelivrEsm: true`

Version 2 requested jsDelivr's build (`/+esm`) for each `import`. To keep that, set the mode.

```js
// Before
CDNImports({ cdn: "jsdelivr", useJsdelivrEsm: true });

// After: always the build, as before
CDNImports({ cdn: "jsdelivr", mode: "cdn-build" });

// After: the build for a browser build, published files for a Node build
CDNImports({ cdn: "jsdelivr" });
```

In version 2, jsDelivr already used published files for `require()`. Version 3 does that on every CDN.

### esm.sh build settings

The settings move from `cdnOptions` to `build`. `target` and `conditions` move out of `esbuild`. The value `"bundle-deps"` of `bundle` is now `"bundle"`.

```js
// Before
CDNImports({
  cdnOptions: {
    cdn: "esm",
    deps: ["react@19.1.0"],
    external: ["react"],
    esbuild: { target: "es2022", conditions: ["browser"] },
  },
});

// After
CDNImports({
  cdn: "esm",
  build: {
    deps: ["react@19.1.0"],
    external: ["react"],
    target: "es2022",
    conditions: ["browser"],
  },
});
```

### esm.sh `raw`

```js
// Before
CDNImports({ cdnOptions: { cdn: "esm", raw: true } });

// After
CDNImports({ cdn: "esm", mode: "published" });
```

In version 2, esm.sh selected the file. In version 3, the plugin reads `package.json` and selects the file like npm does. It then requests that file with `?raw`.

### esm.unpkg.com builds

```js
// Before
CDNImports({ cdnOptions: { cdn: "unpkg", esm: { target: "node", deps: ["react@19.1.0"] } } });

// After
CDNImports({
  cdn: "unpkg",
  mode: "cdn-build",
  build: { target: "node", deps: ["react@19.1.0"] },
});
```

For `esm: true`, set `mode: "cdn-build"` and no `build`. `conditions` for a build moves from `cdnOptions.conditions` to `build.conditions`.

### UNPKG `conditions` for published files

Version 2 could let UNPKG select the published file with `?conditions=`. UNPKG then served an ES module entry for `require()`, and files that the package does not export. Version 3 removes that mode. The plugin selects the file from the package's `exports` with esbuild's `conditions`.

```js
// Before
await build({
  plugins: [CDNImports({ cdnOptions: { cdn: "unpkg", conditions: ["browser"] } })],
});

// After
await build({
  conditions: ["browser"],
  plugins: [CDNImports({ cdn: "unpkg", mode: "published" })],
});
```

## Behavior that changed

Read this list even if you pass no removed option.

- **`require()`.** A `require()` now always gets published files, on every CDN and in every mode. Version 2 requested a CDN build for `require()` on esm.sh and esm.unpkg.com. Such a build is an ES module, so `require()` did not return the package's own value.
- **Node builds.** With no `mode`, a build with `platform: "node"` now uses published files on every CDN. Version 2 used the CDN build on esm.sh and jsDelivr. Set `mode: "cdn-build"` to get the build.
- **jsDelivr, other builds.** With `cdn: "jsdelivr"` and no `mode`, a build with `platform: "neutral"` or esbuild `conditions` now uses published files too.
- **esm.sh, target.** Every esm.sh build URL now has a `target`: `es2022`, or `node` for a Node build with `mode: "cdn-build"`. Version 2 sent no target, and esm.sh selected the build from the `User-Agent` header.
- **esm.sh and esm.unpkg.com, conditions.** esbuild's `conditions` now reach the CDN build as `build.conditions`. Set `build: { conditions: [] }` to send none.
- **esm.unpkg.com, target.** With `mode: "cdn-build"`, a build with `platform: "node"` now requests `target=node`.
- **Retries.** The plugin now also tries a request again when the answer is status 500.
- **URLs in a CDN build.** A CDN build names other packages by URL. The plugin now requests such a package like a bare import of it, with the package's own `cdn`, `mode`, and `build`. Version 2 used the URL as written and only replaced a pinned version. On esm.sh the query of such a URL now comes from your options, not from the URL. On jsDelivr the plugin replaces a tag or range in such a URL with the exact version.
- **Option errors.** `CDNImports()` throws an error for an unknown `cdn`, `mode`, or `build.target`, and for `build` on jsDelivr.

## New in version 3

- `mode`: one option for all CDNs. Published files now work on esm.sh too.
- `packages`: `cdn`, `mode`, and `build` for single packages, by name or by a pattern such as `@scope/*`.

```js
CDNImports({
  cdn: "jsdelivr",
  packages: { react: { mode: "published" } },
});
```
