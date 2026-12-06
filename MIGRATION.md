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

In version 2, jsDelivr already used published files for `require()`. Version 3 does that on every CDN, with one exception for a shared package. [Behavior that changed](#behavior-that-changed) describes it.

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

- **`require()`.** A `require()` now gets published files, on every CDN and in every mode. Version 2 requested a CDN build for `require()` on esm.sh and esm.unpkg.com. Such a build is an ES module, so `require()` did not return the package's own value.
- **`require()` of a shared package.** One exception to the rule above exists. A shared package is one that your own files import or require, that your `package.json` declares, that a published package declares as a peer dependency, or that `versions` pins. Where an `import` of such a package gets a CDN build, a `require()` of it uses the same build. The plugin puts a small module between them that gives the `require()` the package's own value, so `require("minimist")(args)` works. The bundle then has one copy of the package. To load the published files, set `mode: "published"` for the package. The [README](./README.md#a-require-of-a-shared-package) describes the rule.
- **Node builds.** With no `mode`, a build with `platform: "node"` now uses published files on every CDN. Version 2 used the CDN build on esm.sh and jsDelivr. Set `mode: "cdn-build"` to get the build.
- **jsDelivr, other builds.** With `cdn: "jsdelivr"` and no `mode`, a build with `platform: "neutral"` or esbuild `conditions` now uses published files too.
- **esm.sh, target.** Every esm.sh build URL now has a `target`: `es2022`, or `node` for a Node build with `mode: "cdn-build"`. Version 2 sent no target, and esm.sh selected the build from the `User-Agent` header.
- **esm.sh and esm.unpkg.com, conditions.** esbuild's `conditions` now reach the CDN build as `build.conditions`. Set `build: { conditions: [] }` to send none.
- **esm.unpkg.com, target.** With `mode: "cdn-build"`, a build with `platform: "node"` now requests `target=node`.
- **Retries.** The plugin now also tries a request again when the answer is status 500.
- **Failed CDN builds.** With no `mode`, the plugin now loads the published files of a package when the CDN cannot make its build, and the build reports a warning. Version 2 put jsDelivr's module that throws into the bundle, and failed the build when the CDN answered 404 or 500. Set `mode: "cdn-build"` to keep that. The [README](./README.md#when-a-cdn-build-fails) describes the rule.
- **URLs in a CDN build.** A CDN build names other packages by URL. The plugin now requests such a package like a bare import of it, with the package's own `cdn`, `mode`, and `build`. Version 2 used the URL as written and only replaced a pinned version. On esm.sh the query of such a URL now comes from your options, not from the URL. On jsDelivr the plugin replaces a tag or range in such a URL with the exact version.
- **Option errors.** `CDNImports()` throws an error for an unknown `cdn`, `mode`, `duplicates`, or `build.target`, and for `build` on jsDelivr.

### esbuild options and your own files

Version 2 answered for every import that looked like a package, before esbuild read its own options. Version 3 follows esbuild in these cases. The [README](./README.md#how-imports-resolve) describes each rule.

- **Files of your project.** A name that tsconfig `paths` or `baseUrl` maps to a file now loads that file. So does `@import "theme.css"` or `url(logo.png)` in your own stylesheet when the file is beside the stylesheet. Version 2 requested each of them from the CDN as a package. If you listed such names in `exclude` to work around this, you can remove them. A workspace package that `node_modules` links to a directory of your project now loads from that directory too. A package that is installed in `node_modules` still comes from the CDN.
- **esbuild `alias`.** The option now applies. `alias: { react: "preact/compat" }` loads `preact/compat` from the CDN for `import "react"`. Version 2 ignored the option and loaded React.
- **esbuild `external`.** An entry now also matches an import with a version: `external: ["react"]` keeps `import "react@19.1.0"` in the output. An entry can now match an `https://` import in your own files. Version 2 loaded both.
- **esbuild `packages: "external"`.** With this option the plugin now requests nothing: esbuild keeps every package import in the output. Version 2 ignored the option and bundled the packages.
- **Runtime modules.** An import with a scheme in your own files, such as `cloudflare:email`, now stays external, with a warning. Version 2 left it to esbuild, which failed the build unless `external` listed it. This also applies to a name such as `virtual:config` when the plugin that provides it comes after this one. Register that plugin first, or list the name in `exclude`. The [README](./README.md#other-plugins) describes this.

### Stylesheets, assets, and loaders

- **`url()` with an absolute URL.** `url(https://example.com/a.png)` in a stylesheet now stays as written, as in esbuild alone. Version 2 downloaded the file. An `@import` of an absolute URL is still bundled.
- **Paths in a CDN stylesheet.** `url(fonts/a.woff2)` and `@import "base.css"` in a stylesheet of a package now name the file beside the stylesheet. Version 2 requested a package named `fonts` or `base.css`, so a stylesheet such as KaTeX's did not build. `url(#name)` stays as written.
- **A file with no loader.** A font, an image, or a `.wasm` file that has no loader now fails the build with an error that names the URL and the `loader` entry to add. Version 2 loaded such a file with `defaultLoader`, which was JavaScript unless you set it, and esbuild reported a syntax error. `defaultLoader` still applies when you set it.
- **`.module.css`.** A file whose name ends with `.module.css` now uses esbuild's `local-css` loader, as a local file does: the import gives the class names. Set `loader: { ".module.css": "css" }` for a global stylesheet. An entry of `loader` with more than one part, such as `.module.css`, now applies.
- **Names of emitted files.** With the `file` and `copy` loaders, a query in the URL of a file is no longer a part of the name of the emitted file. `import url from "https://example.com/a.wasm?v=2"` now emits `a-<hash>.wasm`, and the import gives `./a-<hash>.wasm?v=2`. Version 2 named the file `a-<hash>.wasm?v=2`.
- **`with { type: "json" }`.** An import with this attribute now uses the JSON loader for every URL.

### Published files

- **`sideEffects`.** The plugin now passes the `sideEffects` field of a package's `package.json` on to esbuild. A script of a package with `"sideEffects": false` leaves the bundle when nothing uses its exports, and esbuild removes `import "pkg"` of such a package with its warning `ignored-bare-import`. This is what esbuild does for a package in `node_modules`. The warning can also name an import inside a package, which esbuild hides for `node_modules`; `logOverride: { "ignored-bare-import": "silent" }` turns it off. Bundles can get smaller. A package that declares the field although a file does have an effect loses that effect. A CDN build is not affected.
- **TypeScript source.** A relative import in a published TypeScript file now finds `./impl.ts` for `./impl` and for `./impl.js`, as esbuild does for local files. Version 2 requested the path as written. Imports in JavaScript files are requested as before.
- **`import "pkg/"`.** A trailing slash names the package itself. For a CDN build on esm.sh and esm.unpkg.com, `pkg/` is now the same module as `pkg`.

### Versions

An exact version is one published version, such as `19.3.1`. A tag such as `latest` and a range such as `^19.0.0` are not exact. The [README](./README.md#versions-1) describes the rule in full.

- **Exact versions in every URL.** The plugin now gives each package an exact version before it requests the package, on every CDN. A module ID is the URL by which esbuild knows a module, for example in the metafile and in error messages. A module ID no longer names a tag or a range. With no pin, version 2 requested `https://esm.sh/react@latest`. Version 3 requests `https://esm.sh/react@19.3.1?target=es2022`.
- **One more request on esm.sh.** To get the exact version, the plugin requests `package.json` for each tag or range, for example `https://esm.sh/react@latest/package.json`. Version 2 did this on jsDelivr and for published files. Version 3 also does it for CDN builds on esm.sh. This is one more request for each package that has no exact version in your options or in the import. An exact pin in `versions` needs no such request.
- **One version of a package.** A range, or an exact version that a CDN wrote into a build, now uses the version of that package that the build already has, if the major version is the same. If a CDN wrote an exact version of another major version, the plugin reads the range that the importing package declares, and uses the version in the build if the range allows it. An app that imports `react` and `zustand` gets one React with no pin. Version 2 gave such an app two copies of React on jsDelivr, unless you pinned React to the version that jsDelivr's build of zustand names.
- **A report of duplicates.** The build now reports a warning when the bundle contains two versions of a shared package, contains one package as a CDN build and as published files, or contains one file of a shared package from two CDN builds with different `build` settings. A shared package is one that your code imports, that your `package.json` declares, that a package declares as a peer dependency, or that `versions` pins. Two versions of any other package are normal in a dependency tree, and the plugin does not report them. The warning names the package, who imports each copy, and the option to add. Set `duplicates: "error"` to make it a build error, or `duplicates: "ignore"` to get no report.
- **The warning for a version that the CDN does not give.** If the plugin cannot read the exact version of a tag or range, it keeps the tag or range in the URL and reports a warning. Version 2 did this on jsDelivr only. Version 3 does it on every CDN.

### Versions from your `package.json`

Read this if your project has a `package.json` that lists a package that your code imports through the plugin.

The plugin now reads the `package.json` of your project. An import in your own files with no version and no `versions` pin requests the range that this file declares. Version 2 requested `latest`.

```js
// package.json: { "dependencies": { "react": "^18.2.0" } }
import { createElement } from "react";
// Version 2: react@latest, the newest React.
// Version 3: react@^18.2.0, which is React 18.3.1.
```

- The plugin uses the nearest `package.json` at or above the file that contains the import.
- It reads `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies`, in this order.
- It ignores a range that a CDN cannot resolve, such as `workspace:*` or `catalog:`. The import then means `latest`, as before.
- It does not read `overrides`, `resolutions`, or the lockfile of your package manager.
- A `versions` pin and a version in the import win over the range, as before.
- A package that your `package.json` declares is a shared package for the report of duplicates.
- If your `package.json` declares a package with the name of a Node builtin, such as `events` or `buffer`, an import of that name in a browser build now loads the npm package from the CDN. Version 2 left the import external unless `versions` pinned the package.

To get the behavior of version 2, turn the option off:

```js
CDNImports({ packageJson: false });
```

The [README](./README.md#packagejson) describes the option.

### Requests: protocols, timeouts, and limits

Read this if your code imports an `http:` URL, runs many builds in one process, or builds a very large graph. The [README](./README.md#network) describes the two options.

- **`http:` URLs.** The plugin now requests `https:` URLs only. An import of an `http:` URL, and a redirect to an `http:` URL, is a build error. Version 2 requested both. To get that back, set the protocols:

```js
CDNImports({ network: { protocols: ["https:", "http:"] } });
```

- **URLs with a user name or a password.** Such a URL is now refused with an error that says so. In version 2 the request failed after three attempts with `Failed to fetch CDN module`.
- **Redirects.** The plugin now follows redirects itself, at most 10 for one request. Version 2 let Node follow up to 20. Set `limits.maxRedirects` to change the number. `0` follows no redirect.
- **A timeout for each request.** One attempt of a request now ends after 30 seconds, for its redirects, its headers, and its body together. The plugin then tries one more time. If that attempt takes too long too, the build fails with an error that names `limits.requestTimeout`. Version 2 had no timeout of its own.
- **Limits for one build.** A build now fails after 10,000 requests, for a response body above 100 MiB, and for a URL above 8,192 characters. Version 2 had no such limit. The `limits` option changes each value:

```js
CDNImports({ limits: { maxRequests: 50_000, maxResponseBytes: 500 * 1024 * 1024 } });
```

- **Request slots.** Each build now makes up to 24 requests at the same time. In version 2, all builds of one process shared 24 slots. A process that runs many builds at once now opens more connections. Set `limits.concurrentRequests` to a lower number for each build if the CDN answers 429 or 503.
- **Request errors.** An error for a request that fails, for a refused URL, and for a reached limit is now a build error on the import, with no stack of the plugin. The text of `Failed to fetch CDN module …` and `failed to load …` is the same as before. The error object, with its cause, is the `detail` of the esbuild message.

### Requests in one build

- **One build requests a URL once.** Every part of the plugin that needs a URL in one build gets the same answer: a search for an omitted extension, the loader, and a second module of the same file. A JSON file that one import loads with `with { type: "json" }` and one without is now requested once. esbuild still makes two modules of it.

### Requests that a rebuild no longer makes

Read this if you use watch or serve mode, or a test that counts requests. The [README](./README.md#cache) describes the option.

- **A rebuild reuses answers that can never change.** The plugin now keeps each answer for an exact version in memory, for the life of the plugin instance. A rebuild of one esbuild context then requests only tags and ranges, and a build failure is requested again. Version 2 requested every file again in each rebuild. To get that back, set `cache: false`.

### Imports that the plugin now refuses

Read this if an import of a package in your code has a query, or if you use a package whose `package.json` names a file outside the package. The [README](./README.md#checks-that-are-always-on) describes the checks.

- **A query or a fragment in a package import.** An import such as `react@19.1.0?dev` or `pkg/file.css?inline` is now a build error. Version 2 put the text after `?` into the URL of the request. Import the full URL, or use the `build` option:

```js
// Before
import React from "react@19.1.0?dev";
```

```js
// After: the URL with its query
import React from "https://esm.sh/react@19.1.0?dev";
```

```js
// After: the build option
CDNImports({ cdn: "esm", build: { dev: true } });
```

- **An import in a package that esbuild's `alias` option replaces.** The part of such an import behind the alias key is checked in the same way. `react/../../file.txt` in a module from a CDN is a build error, whatever the alias of `react` is.
- **`..`, a backslash, or an encoded dot or slash in a package import.** An import such as `pkg/../other/file.js`, `pkg/..\file.js`, or `pkg/%2e%2e/file.js` is now a build error. Such an import requested a file outside the package. Import the other package by its name.
- **A file outside the package in a `package.json`.** A target in `exports`, `imports`, `main`, `module`, `browser`, or a nested `package.json` that leaves the package root, or that names another host, is now a build error. Version 2 requested the URL. A nested `package.json` can still name a file above its own directory, as `rxjs/operators` does.
- **A `package.json` that is not a JSON object.** If a CDN answers a `package.json` request with status 200 and a body that is not a JSON object, the import now fails with an error that names the package and the URL. Version 2 reported a warning and requested the package URL as written, or failed with a `TypeError`. A request that gets no `package.json`, such as a 404, keeps the warning and the fallback.
- **Control characters in messages.** A warning or an error now shows a control character from a package or from a CDN as `\u{…}`.
- **The lockfile.** A lockfile with a key that holds a control character is now not valid, and the build fails when it starts. Delete the entry that the error names.

### Options that the plugin now checks

Read this if you write the options in JavaScript. TypeScript already rejected these.

- **A misspelled option is an error.** An unknown key at the top level, in a `packages` entry, or in `build`, such as `lockFile` or `packages: { react: { mod: "published" } }`, now throws when you call `CDNImports()`. Version 2 ignored it.
- **A value of the wrong type is an error**, such as `versions: { react: 19 }`, `exclude: "react"`, or `build: { dev: "false" }`. Version 2 failed later with a `TypeError`, or sent the wrong value to the CDN.

### A CDN that fails while the plugin looks for a file

When an import omits the extension, as in `require("./lib")`, the plugin requests the candidates in turn. Only a 404 or 410 now means that a candidate does not exist. A 503 after its retries, or a connection that fails, is a build error. Version 2 went on to the next candidate, and could bundle another file, or a package of another name.

## New in version 3

- `mode`: one option for all CDNs. Published files now work on esm.sh too.
- `packages`: `cdn`, `mode`, and `build` for single packages, by name or by a pattern such as `@scope/*`.
- `duplicates`: `"warn"` (the default), `"error"`, or `"ignore"` for a package that the bundle contains twice.
- `packageJson`: `true` (the default) reads the versions of your own imports from the nearest `package.json`. A path names the file to read. `false` reads no file.
- `lockfile`: off by default. `true` keeps the exact version of each tag and range in the file `cdn-imports-lock.json`. Later builds use that version and do not ask the CDN again. `{ frozen: true }` is for CI: a tag or range that the file does not have fails the build. The [README](./README.md#lockfile) describes the option.
- `resolvePackage`: a function that the plugin calls for each package request, before it selects the version, the CDN, and the mode. It sees the importer. It can return a version, a CDN, a mode, build settings, a URL for the module, or `external: true` for that request. The [README](./README.md#resolvepackage) describes the option.
- `network`: the hosts and protocols that the plugin can request. `hosts: "cdn"` allows only the hosts of the three CDNs. The plugin checks each request and each step of a redirect. The [README](./README.md#network) describes the option.
- `cache`: keeps the answers that can never change. In memory by default; `true` or a directory keeps them on disk too, for later builds and for CI. `{ offline: true }` makes no request: with a lockfile, CI can build from the cache alone. The [README](./README.md#cache) describes the option.
- `limits`: a timeout for each request and for a build, and limits for the requests, the bytes, the URL length, the redirects, and the concurrent requests of one build. The [README](./README.md#limits) describes the option, and [Use in a service that bundles code from its users](./README.md#use-in-a-service-that-bundles-code-from-its-users) shows both options in a service.

```js
CDNImports({
  cdn: "jsdelivr",
  packages: { react: { mode: "published" } },
});
```
