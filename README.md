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
      // Available CDNs: "esm", "unpkg", "jsdelivr"
      cdn: "esm",
      versions: {
        // The version of the package to use
        // If not specified, the latest version will be used
        react: "17.0.2",
        "react-dom": "17.0.2",
      },
      // This will not be resolved to a CDN URL
      exclude: ["@prisma/client"],
    }),
  ],
});
```

## How imports resolve

The plugin turns `import "preact"` into a URL in one of two ways. Which one applies depends on whether the CDN builds the package or serves its published files.

**The CDN builds the package.** This is the default on esm.sh, and for `import` on jsDelivr (`useJsdelivrEsm`, on by default). UNPKG builds on esm.unpkg.com when you set `cdnOptions: { cdn: "unpkg", esm: true }`. The plugin requests the CDN's own package URL, such as `https://esm.sh/preact@10.26.9/hooks` or `https://cdn.jsdelivr.net/npm/preact@10.26.9/hooks/+esm`, and the CDN chooses the entry file. A CDN build imports its dependencies through the same kind of URL. Your import of `preact` and a library's import of `preact` therefore name one module, and the bundle contains one copy. On jsDelivr and esm.unpkg.com, a tag or range such as `latest` or `^10` is first pinned to the exact version in `package.json`, because their builds import exact versions. esm.unpkg.com caches a build by its path and ignores the options of later requests. A cached build can import a package without your query, at another version than `deps` names, or by URL although `external` lists it. The plugin requests each package that a build imports with your `cdnOptions`, so that those imports and your own name the same module. It cannot change the cached build itself: `dev: true` may still return a production build.

A `versions` pin also applies inside a CDN build. A library's build may import `react@>=18` or an older exact version, which would add a second React next to the one your code imports. The plugin rewrites such a package URL to the pinned version, so pin every package that must exist once. It leaves the URL alone, and reports a warning, when the build asks for another major version than the pin.

In this mode the CDN decides which export conditions apply. esbuild's `platform` and `conditions` do not reach it. To choose them, use `cdnOptions` on esm.sh or UNPKG, or use published files as described next.

If jsDelivr cannot build a package, it answers with a stub that throws when the bundle runs. The build reports a warning that names the module and jsDelivr's reason.

**The CDN serves published files.** This applies to UNPKG, to jsDelivr with `useJsdelivrEsm: false`, and to `require()` on jsDelivr. The plugin resolves the package the way npm and a bundler do:

1. It picks the version: a `versions` pin, then the version in the import, then the range that the importing package declares, then `latest`. A pin always applies to your own imports and to peer dependencies. For a package's regular dependency it applies when the declared range allows the pin's major version (its minor version below 1.0.0), as `^19.2.0` allows a pin of `19.1.0`. A package that needs another major version, as `^4.0.0` beside a pin of `6.2.1`, gets that version as well, with a warning. It reads `package.json` for that version and uses the exact version it reports in every file URL. Two ranges that resolve to one version share one module.
2. It selects the entry from `exports`, or from the legacy fields, using esbuild's `platform`, `conditions`, and `mainFields`. Like esbuild, it reads `browser`, `module`, then `main` for a browser build, and `main` before `module` otherwise. A package with no entry field loads `index.js`.
3. On the browser platform it applies the `browser` field object. A file or module mapped to another file is replaced. One mapped to `false` becomes an empty module.
4. It resolves `#name` imports through the package's `imports` field.
5. If an import omits the extension or names a directory, such as `./utils`, `./source`, or `lodash/get`, it requests the candidates on the same host in order and uses the first file that exists. That file is downloaded once: the load step reuses the response. For `import` it tries `.js`, `.mjs`, and `.json`; for `require()` it tries `.js`, `.json`, `.node`, and `.cjs`; then the same extensions for `index` in that directory. A subpath that is a directory with its own `package.json`, such as `rxjs/operators`, uses the entry that file names.

An import such as `cloudflare:email` inside a package names a runtime module, not an npm package. The plugin leaves it external and reports a warning, unless esbuild's `external` option already lists it.

Node builtins such as `fs` stay external. npm also has packages with a builtin's name, such as `events` and `buffer`. In a browser build, the name means the npm package when `versions` pins it or when the importing package declares it as a dependency. `require("events/")`, with a trailing slash, always means the npm package.

On jsDelivr with `useJsdelivrEsm` on, a stylesheet or other non-JavaScript file such as `pkg/style.css` is requested as a published file, because jsDelivr only builds JavaScript.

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

A request that fails with status 429, 502, 503, or 504, or with a connection error, is tried up to three times.

## Provider request options

The default resolver selects package entries before loading them. Set `cdnOptions` to let a provider choose the entry and pass explicit query settings. The options apply to npm requests, not explicit HTTP imports or URLs already emitted by a provider.

```ts
CDNImports({
  versions: { "react-dom": "19.1.0" },
  exclude: ["my-local-package"],
  cdnOptions: {
    cdn: "esm",
    deps: ["react@19.1.0"],
    external: ["react"],
    esbuild: { target: "es2022", conditions: ["browser"] },
  },
});
```

| Setting                                                                     | Effect                                                                                                                                         |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `exclude`                                                                   | Leave matching source package imports to esbuild or another plugin. It does not add a CDN query.                                               |
| esbuild `external`                                                          | Leave matching imports in the output bundle.                                                                                                   |
| `cdnOptions.external` (esm.sh) or `cdnOptions.esm.external` (esm.unpkg.com) | Ask the provider not to bundle a dependency. If the returned module still imports it, esbuild can resolve it unless you also mark it external. |
| `versions`                                                                  | Set the version the plugin requests for a package.                                                                                             |
| `cdnOptions.deps` (esm.sh) or `cdnOptions.esm.deps` (esm.unpkg.com)         | Set versions for dependencies within the provider's transform.                                                                                 |

For UNPKG, use `{ cdn: "unpkg", conditions: ["browser"] }` to request published files with a custom export condition. Set `esm: { target: "node" }` to request a transform from `esm.unpkg.com`. Raw mode is separate from build options. jsDelivr uses `useJsdelivrEsm` instead of transform query parameters.

## Development and releases

The resolver is split by the question each module answers:

| Question                                                               | Module                                                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| What does an import in my own file resolve to?                         | `src/source-import-resolver.ts`                                                                                            |
| What does an import inside a downloaded module resolve to?             | `src/cdn-module-import-resolver.ts`                                                                                        |
| Does the CDN build this package, or do we resolve its published files? | `src/npm-package-resolver.ts`, which asks the provider                                                                     |
| How is a published package resolved to a file?                         | `src/published-package-resolver.ts`, `src/package-entries.ts`, `src/package-browser-map.ts`, `src/published-file-probe.ts` |
| Which version does a pin, range, or tag mean?                          | `src/package-versions.ts`, `src/package-manifest-store.ts`                                                                 |
| How is a module fetched and which loader does it get?                  | `src/cdn-module-loader.ts`, `src/module-loader-selection.ts`, `src/cdn-fetch.ts`                                           |

Everything that is specific to one CDN lives in that CDN's folder, behind the `CdnProvider` interface in `src/cdn-provider.ts`:

| Folder          | Holds                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| `src/jsdelivr/` | When jsDelivr builds a `+esm` module, how to read its build URLs, and how to recognise its failed-build stub |
| `src/esm-sh/`   | esm.sh package URLs, build output paths, and its `cdnOptions`                                                |
| `src/unpkg/`    | unpkg.com and esm.unpkg.com requests and their `cdnOptions`                                                  |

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
