# esbuild-plugin-cdn-imports

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]

✨ Intercepts imports and resolves them to a CDN URL - useful for places where the filesystem is not available, such as in the browser.

> [!NOTE]
> Be aware that there is some dependencies which doesn't work when imported from a CDN Url.

## 📦 Installation

```sh
npm install -D esbuild esbuild-plugin-cdn-imports
```

## 📚 Usage

Add this to your build file

```js
import { build } from "esbuild";
import { CDNImports } from "esbuild-plugin-cdn-imports";

const yourConfig = {};

await build({
  ...yourConfig,
  plugins: [
    CDNImports({
      // Available CDNs: "esm" (esm.sh, the default), "jsdelivr", "unpkg"
      cdn: "esm",
      versions: {
        // The version of the package to use
        // If not specified, the latest version will be used
        react: "19.1.0",
        "react-dom": "19.1.0",
      },
      // This will not be resolved to a CDN URL
      exclude: ["@prisma/client"],
    }),
  ],
});
```

The plugin works with no options. Each decision that it takes has an option that overrides it. Version 3 changed the options. If you come from version 2, read the [migration guide](./MIGRATION.md).

## Options

A CDN can serve a package in two ways. The options use these two terms:

- **CDN build**: the CDN bundles the files of one package, or one file of it, into an ES module. The build does not contain the package's dependencies. It imports them by CDN URL. jsDelivr builds at `<path>/+esm`, esm.sh builds every package URL, and UNPKG builds on esm.unpkg.com.
- **Published files**: the files that the package author published to npm. The plugin reads `package.json` and resolves the package like npm and esbuild do. esbuild bundles the files. The plugin makes one request for each file.

| Option                   | Type                                   | Default  | What it sets                                          |
| ------------------------ | -------------------------------------- | -------- | ----------------------------------------------------- |
| `cdn`                    | `"esm" \| "jsdelivr" \| "unpkg"`       | `"esm"`  | The CDN for all packages.                             |
| `mode`                   | `"auto" \| "cdn-build" \| "published"` | `"auto"` | CDN build or published files.                         |
| `build`                  | object                                 | `{}`     | Settings for CDN builds.                              |
| `versions`               | `Record<string, string>`               | `{}`     | The version of a package: exact, a range, or a tag.   |
| `packages`               | `Record<string, PackageSettings>`      | `{}`     | `cdn`, `mode`, and `build` for single packages.       |
| `exclude`                | `string[]`                             | `[]`     | Packages that the plugin leaves to esbuild.           |
| `defaultLoader`          | esbuild `Loader`                       | not set  | The loader for a file without a known extension.      |
| `relativeImportsHandler` | function                               | not set  | A callback for relative imports in your own files.    |
| `debug`                  | `boolean`                              | `false`  | Logs each resolve and load step with `console.debug`. |

The plugin checks the options when you call `CDNImports()`. It throws an error for an unknown `cdn`, `mode`, or `build.target`, for `build` on jsDelivr, and for the removed options `useJsdelivrEsm` and `cdnOptions`.

### `cdn`

`"esm"` is esm.sh, `"jsdelivr"` is cdn.jsdelivr.net, and `"unpkg"` is unpkg.com.

### `mode`

`"cdn-build"` requests a CDN build. `"published"` requests published files. `"auto"` requests a CDN build only where the CDN can make one that matches your esbuild build.

| CDN      | `auto`, browser build                                                                                      | `auto`, Node build | `cdn-build`                                                                                             | `published`                            |
| -------- | ---------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| esm.sh   | CDN build                                                                                                  | Published files    | CDN build                                                                                               | Published files, requested with `?raw` |
| jsDelivr | CDN build (`/+esm`). Published files when esbuild has `conditions`, and for a path that is not JavaScript. | Published files    | `/+esm` for JavaScript. Published files for CSS `@import` and asset paths, which jsDelivr cannot build. | Published files                        |
| UNPKG    | Published files                                                                                            | Published files    | CDN build from esm.unpkg.com                                                                            | Published files                        |

A Node build is a build with esbuild's `platform: "node"`. Two rules apply on every CDN:

- **A `require()` gets published files, in every mode.** A CDN build is an ES module. A `require()` of an ES module returns an object that holds the package's value under `default`, so `require("minimist")(args)` fails with `minimist is not a function`.
- **A Node build gets published files in `auto` mode.** CDNs make their builds for browsers. In a measurement of 42 Node libraries on esm.sh, each loaded with `import` and with `require()`, published files worked in 84 of 84 cases, and builds for Node in 63 of 84. `mode: "cdn-build"` still requests the build for Node.

jsDelivr also uses published files for the `neutral` platform and for esbuild `conditions`, because `/+esm` is a browser build that accepts no settings. UNPKG uses published files in `auto` mode because esm.unpkg.com keeps one build for each path and ignores the settings of later requests.

### `build`

`build` holds the settings for CDN builds. The plugin ignores it for published files. jsDelivr builds accept no settings, so `build` together with `cdn: "jsdelivr"` is an error.

```js
CDNImports({
  cdn: "esm",
  versions: { "react-dom": "19.1.0" },
  build: {
    deps: ["react@19.1.0"],
    external: ["react"],
    target: "es2022",
    conditions: ["browser"],
  },
});
```

| Setting      | Type                      | Default                                                                                                                                                                                                  | Effect                                                                                             |
| ------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `target`     | `string`                  | `"node"` when esbuild's `platform` is `"node"`. Otherwise `"es2022"` on esm.sh, and UNPKG's own default. In `auto` mode a Node build uses published files, so `"node"` applies with `mode: "cdn-build"`. | The JavaScript version or runtime that the CDN builds for.                                         |
| `conditions` | `string[]`                | esbuild's `conditions` option, when it is set and not empty                                                                                                                                              | The export conditions that the CDN uses to select files.                                           |
| `deps`       | `string[]`                | not set                                                                                                                                                                                                  | `["react@19.1.0"]` makes the CDN build dependencies against these versions.                        |
| `alias`      | `Record<string, string>`  | not set                                                                                                                                                                                                  | `{ react: "preact/compat" }` replaces one dependency with another in the build.                    |
| `dev`        | `boolean`                 | `false`                                                                                                                                                                                                  | Requests a development build.                                                                      |
| `external`   | `true \| string[]`        | not set                                                                                                                                                                                                  | Leaves these dependencies as bare imports in the build. `true` means all of them.                  |
| `bundle`     | `"bundle" \| "no-bundle"` | not set                                                                                                                                                                                                  | esm.sh only. `"bundle"` puts dependencies into the build. `"no-bundle"` keeps every file separate. |

esm.sh accepts the targets `es2015` to `es2024`, `esnext`, `node`, `deno`, and `denonext`. UNPKG accepts `es2015` to `es2024`, `esnext`, and `node`. Any other value is an error.

The plugin writes a target into every esm.sh build URL. Without a target, esm.sh selects the build from the `User-Agent` header of the request. The same options then give different bundles in Node.js, Bun, and Deno.

These options look alike but do different things:

| Option             | Effect                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exclude`          | Leaves matching imports in your own files to esbuild or to another plugin. It adds nothing to a CDN request.                                          |
| esbuild `external` | Leaves matching imports in the output bundle.                                                                                                         |
| `build.external`   | Asks the CDN not to put a dependency into its build. If the build still imports it, the plugin resolves it unless esbuild's `external` also lists it. |
| `versions`         | Sets the version that the plugin requests for a package.                                                                                              |
| `build.deps`       | Sets the versions of dependencies inside a CDN build.                                                                                                 |

### `versions`

A value is an exact version, a range, or a tag: `{ react: "19.1.0", preact: "^10.26.0", zod: "next" }`. A package without an entry uses the version in the import, then the range that the importing package declares, then `latest`.

### `packages`

`packages` sets `cdn`, `mode`, and `build` for single packages. A key is a package name, or a pattern with `*` such as `@scope/*`. A value overrides the global option of the same name. The plugin merges `build` with the global `build`, one setting at a time.

```js
CDNImports({
  cdn: "jsdelivr",
  packages: {
    // Request the published files of this package.
    react: { mode: "published" },
    // Request these packages from esm.sh as development builds.
    "@scope/*": { cdn: "esm", build: { dev: true } },
  },
});
```

One entry applies to a package. An exact name wins over a pattern. If more than one pattern matches, the longest pattern wins. If two patterns have the same length, the first one wins.

The settings of a package apply to every import of it: in your own files, in published files, and in URLs that a CDN build names. The file that imports a package does not change how the plugin requests it. One exception exists: a `require()` always loads published files. [How imports resolve](#how-imports-resolve) describes it.

### `exclude`

The plugin does not resolve a package that `exclude` lists. esbuild resolves it, for example from the local `node_modules` directory.

### `defaultLoader` and `relativeImportsHandler`

[Loaders](#loaders) describes `defaultLoader`. The plugin calls `relativeImportsHandler(args, build)` for each relative import in your own files. The callback returns what an esbuild `onResolve` callback returns.

## How imports resolve

The plugin turns `import "preact"` into a URL in one of two ways. The [`mode`](#mode) of the package decides which one.

**CDN build.** This is the default for an `import` in a browser build on esm.sh and on jsDelivr. The plugin requests the CDN's own package URL, such as `https://esm.sh/preact@10.26.9/hooks?target=es2022` or `https://cdn.jsdelivr.net/npm/preact@10.26.9/hooks/+esm`, and the CDN selects the entry file. A CDN build imports its dependencies through the same kind of URL. Your import of `preact` and a library's import of `preact` therefore name one module, and the bundle contains one copy. On jsDelivr and esm.unpkg.com, the plugin first replaces a tag or range such as `latest` or `^10` with the exact version in `package.json`, because their builds import exact versions.

The CDN selects the files of a build, so esbuild's `platform` and `conditions` must reach the CDN. The plugin sends them as the `target` and `conditions` of the [`build`](#build) option. jsDelivr accepts neither, which is why its `auto` mode uses published files for custom conditions.

**URLs in a CDN build.** A CDN build names other packages by URL, such as `/npm/react@19.0.0/+esm`, `/react@>=18.0.0?target=es2022`, or `https://esm.unpkg.com/react@19.3.1`. The plugin requests such a package like a bare import of it. It uses the package's own `cdn`, `mode`, and `build`. So your import of a package and a build's import of it name one module. The plugin selects the version in this order:

1. A `versions` pin, when the build's version allows the pin's major version (its minor version below 1.0.0). A library's build can import `react@>=18` or an older exact version, which adds a second React next to the one that your code imports. Pin every package that must exist once. If the build asks for another major version than the pin, the plugin keeps the build's version and reports a warning.
2. The version that `build.deps` names for the package.
3. The version in the URL.

If `build.external` lists the package and esbuild's `external` lists the bare import, the import stays external. The plugin uses these URLs as written: a build output path such as `/react@19.1.0/es2022/react.mjs`, a relative path, a published file, and esm.unpkg.com's replacements for Node builtins (`@jspm/core`).

esm.unpkg.com keeps one build for each path and ignores the settings of later requests. A stored build can import a package without your settings, at another version than `build.deps` names, or by URL although `build.external` lists it. The rules above correct those imports. The plugin cannot change the stored build: `dev: true` can still return a production build.

If jsDelivr cannot build a package, it answers with a module that throws an error when the bundle runs. The build reports a warning that names the module and jsDelivr's reason. Set `mode: "published"` for that package in `packages`.

A `require()` always loads published files, on every CDN. If your code imports a package from a build, and your code or a published CommonJS file calls `require()` for the same package, the bundle contains two copies. For example, `packages: { "react-dom": { mode: "published" } }` on jsDelivr gives two copies of React, because the published files of `react-dom` call `require("react")`. Set `mode: "published"` for the shared package too.

With `mode: "cdn-build"`, a Node build on esm.sh requests `?target=node`. Some of those builds do not work. The build of `vue@3.5.13` for Node has no named exports, so `import { ref } from "vue"` fails with `No matching export`. Use `auto` mode, or set `mode: "published"` for that package in `packages`.

esm.sh has no build for a package whose entry is a JSON file, such as `spdx-license-ids`. The request answers 404 for every target, so an `import` of such a package also fails in a browser build. Set `mode: "published"` for that package in `packages`.

**Published files.** This is the default on UNPKG, for every `require()`, and for a Node build. On jsDelivr it also applies to builds with custom conditions. The plugin resolves the package like npm and a bundler do:

1. It picks the version: a `versions` pin, then the version in the import, then the range that the importing package declares, then `latest`. A pin always applies to your own imports and to peer dependencies. For a package's regular dependency it applies when the declared range allows the pin's major version (its minor version below 1.0.0), as `^19.2.0` allows a pin of `19.1.0`. A package that needs another major version, as `^4.0.0` beside a pin of `6.2.1`, gets that version as well, with a warning. It reads `package.json` for that version and uses the exact version it reports in every file URL. Two ranges that resolve to one version share one module.
2. It selects the entry from `exports`, or from the legacy fields, using esbuild's `platform`, `conditions`, and `mainFields`. Like esbuild, it reads `browser`, `module`, then `main` for a browser build, and `main` before `module` otherwise. A package with no entry field loads `index.js`.
3. On the browser platform it applies the `browser` field object. A file or module mapped to another file is replaced. One mapped to `false` becomes an empty module.
4. It resolves `#name` imports through the package's `imports` field.
5. If an import omits the extension or names a directory, such as `./utils`, `./source`, or `lodash/get`, it requests the candidates on the same host in order and uses the first file that exists. That file is downloaded once: the load step reuses the response. For `import` it tries `.js`, `.mjs`, and `.json`; for `require()` it tries `.js`, `.json`, `.node`, and `.cjs`; then the same extensions for `index` in that directory. A subpath that is a directory with its own `package.json`, such as `rxjs/operators`, uses the entry that file names.

An import such as `cloudflare:email` inside a package names a runtime module, not an npm package. The plugin leaves it external and reports a warning, unless esbuild's `external` option already lists it.

Node builtins such as `fs` stay external. npm also has packages with a builtin's name, such as `events` and `buffer`. In a browser build, the name means the npm package when `versions` pins it or when the importing package declares it as a dependency. `require("events/")`, with a trailing slash, always means the npm package.

On jsDelivr, the plugin always requests a stylesheet or other non-JavaScript file such as `pkg/style.css` as a published file, because jsDelivr only builds JavaScript.

esm.sh builds every JavaScript path unless the request has `?raw`. In `published` mode on esm.sh, the plugin adds `?raw` to each file URL. A `package.json` request needs no `?raw`.

esbuild cannot turn a `require()` of a Node builtin into an `import` in ESM output, so a Node bundle of CommonJS packages in `format: "esm"` fails at run time with `Dynamic require of "tty" is not supported`. This happens without the plugin too. Use `format: "cjs"`, or add a `createRequire` banner:

```js
banner: {
  js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);';
}
```

**Full URLs.** An import of an `https://` URL is loaded as written. Relative imports inside it resolve against the final response URL. The plugin reads no `package.json` for it, so `browser` and `imports` maps do not apply to that file.

## Loaders

The plugin chooses the esbuild loader for each downloaded module from the final response URL:

1. esbuild's `loader` option, by file extension. For example, `loader: { ".wasm": "file" }` emits a remote `.wasm` file as an asset.
2. esbuild's defaults: `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`, `.json`, `.css`, and `.txt`.
3. For any other URL, the plugin's `defaultLoader` option if you set it.
4. Otherwise the response content type: JSON and CSS use their loaders, and everything else is JavaScript.

In watch and serve mode, each rebuild asks the CDN again what a tag such as `latest` resolves to.

A request that fails with status 429, 500, 502, 503, or 504, or with a connection error, is tried up to three times. esm.sh sometimes answers 500 (`Storage error, please try again`) for a build file that it serves a second later.

## Development and releases

The resolver is split by the question each module answers:

| Question                                                   | Module                                                                                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| What does an import in my own file resolve to?             | `src/source-import-resolver.ts`                                                                                            |
| What does an import inside a downloaded module resolve to? | `src/cdn-module-import-resolver.ts`                                                                                        |
| Which options exist, and which values are valid?           | `src/plugin-options.ts`, `src/plugin-options-validation.ts`                                                                |
| Which CDN, mode, and build settings does a package get?    | `src/package-request-plan.ts`, which asks the provider                                                                     |
| Which URL does a package request become?                   | `src/npm-package-resolver.ts`                                                                                              |
| How is a published package resolved to a file?             | `src/published-package-resolver.ts`, `src/package-entries.ts`, `src/package-browser-map.ts`, `src/published-file-probe.ts` |
| Which version does a pin, range, or tag mean?              | `src/package-versions.ts`, `src/package-manifest-store.ts`                                                                 |
| How is a module fetched and which loader does it get?      | `src/cdn-module-loader.ts`, `src/module-loader-selection.ts`, `src/cdn-fetch.ts`                                           |

Everything that is specific to one CDN lives in that CDN's folder, behind the `CdnProvider` interface in `src/cdn-provider.ts`:

| Folder          | Holds                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `src/jsdelivr/` | When jsDelivr builds a `+esm` module, how to write and read its build URLs, and how to recognise its failed-build stub |
| `src/esm-sh/`   | esm.sh package URLs with their build settings, build output paths, and the `?raw` mark for published files             |
| `src/unpkg/`    | esm.unpkg.com package URLs with their build settings, and its replacements for Node builtins                           |

To support another CDN, add a folder with a provider and register it in `src/cdn-provider-registry.ts`.

Run `pnpm test:offline` for fixed resolver cases and `pnpm test:fuzz` for generated cases. See [Provider fuzz tests](./test/fuzz/README.md) to run more cases or replay a failure. `pnpm test:live` runs the real CDN fixtures.

Run `pnpm test:packed` to build and install the tarball in a clean consumer and check live CDN imports. This opt-in matrix includes known failures. See [Packed consumer tests](./test/packed/README.md) for requirements and how to read the results.

The plugin requires Node.js 22 or later because `cdn-resolve` v3 requires Node.js 22. This changes where the plugin runs, not which platform the consumer bundle targets. Use Node.js 24 to install dependencies and build the package. CI checks the CommonJS and ESM entry points, and the compatibility workflow also imports the built package under Node.js 22.0.0.

The shared release workflow stages the npm package and creates the Git tag after npm approval. Before the first dispatch, configure the GitHub environments `npm-registry` and `release-approval`. Limit them to the default branch and require a reviewer. Set up npm trusted publishing for this repository, `release.yaml`, and the `npm-registry` environment. Allow staging, not direct publishing.

Commit the next package version to `main`. Dispatch **Release** from `main` and follow the approval links in the run summary. Do not push a release tag by hand. See the [shared workflow setup](https://github.com/luxass/shared-workflows/blob/v0.17.1/.github/workflows/reusable-release-npm-staged.md) for details.

## 📄 License

Published under [MIT License](./LICENSE).

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/esbuild-plugin-cdn-imports?style=flat&colorA=18181B&colorB=4169E1
[npm-version-href]: https://npmjs.com/package/esbuild-plugin-cdn-imports
[npm-downloads-src]: https://img.shields.io/npm/dm/esbuild-plugin-cdn-imports?style=flat&colorA=18181B&colorB=4169E1
[npm-downloads-href]: https://npmjs.com/package/esbuild-plugin-cdn-imports
