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
        // If not specified, the range in your package.json is used, and then the latest version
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

| Option                   | Type                                   | Default  | What it sets                                                   |
| ------------------------ | -------------------------------------- | -------- | -------------------------------------------------------------- |
| `cdn`                    | `"esm" \| "jsdelivr" \| "unpkg"`       | `"esm"`  | The CDN for all packages.                                      |
| `mode`                   | `"auto" \| "cdn-build" \| "published"` | `"auto"` | CDN build or published files.                                  |
| `build`                  | object                                 | `{}`     | Settings for CDN builds.                                       |
| `versions`               | `Record<string, string>`               | `{}`     | The version of a package: exact, a range, or a tag.            |
| `packageJson`            | `boolean \| string`                    | `true`   | The versions of your own imports, from your `package.json`.    |
| `lockfile`               | `boolean \| string \| object`          | `false`  | A file that keeps the exact version of each tag and range.     |
| `packages`               | `Record<string, PackageSettings>`      | `{}`     | `cdn`, `mode`, and `build` for single packages.                |
| `resolvePackage`         | function                               | not set  | A function that can change each package request.               |
| `duplicates`             | `"warn" \| "error" \| "ignore"`        | `"warn"` | What the plugin does when the bundle contains a package twice. |
| `exclude`                | `string[]`                             | `[]`     | Packages that the plugin leaves to esbuild.                    |
| `defaultLoader`          | esbuild `Loader`                       | not set  | The loader for a file without a known extension.               |
| `relativeImportsHandler` | function                               | not set  | A callback for relative imports in your own files.             |
| `debug`                  | `boolean`                              | `false`  | Logs each resolve and load step with `console.debug`.          |
| `network`                | object                                 | `{}`     | The hosts and protocols that the plugin can request.           |
| `limits`                 | object                                 | `{}`     | How much one build can spend on requests.                      |
| `cache`                  | `boolean \| string \| object`          | memory   | Keeps answers that can never change, in memory or on disk.     |

The plugin checks the options when you call `CDNImports()`. It throws an error for an unknown `cdn`, `mode`, `duplicates`, `packageJson`, `lockfile`, or `build.target`, for `build` on jsDelivr, for a `resolvePackage` that is not a function, and for the removed options `useJsdelivrEsm` and `cdnOptions`.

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

- **A `require()` gets published files, in every mode.** A CDN build is an ES module. A `require()` of an ES module returns an object that holds the package's value under `default`, so `require("minimist")(args)` fails with `minimist is not a function`. One exception exists: a `require()` of a shared package uses the CDN build that an `import` of the package gets. [A `require()` of a shared package](#a-require-of-a-shared-package) describes it.
- **A Node build gets published files in `auto` mode.** CDNs make their builds for browsers. In a measurement of 42 Node libraries on esm.sh, each loaded with `import` and with `require()`, published files worked in 84 of 84 cases, and builds for Node in 63 of 84. `mode: "cdn-build"` still requests the build for Node.

jsDelivr also uses published files for the `neutral` platform and for esbuild `conditions`, because `/+esm` is a browser build that accepts no settings. UNPKG uses published files in `auto` mode because esm.unpkg.com keeps one build for each path and ignores the settings of later requests.

#### A `require()` of a shared package

A shared package is a package that your code and a library must use as one instance, as React is. [`duplicates`](#duplicates) lists the four cases in which the plugin treats a package as shared.

If an `import` of a shared package gets a CDN build, and a `require()` of it loads published files, the bundle contains the package twice. Here is an example. You build for the browser on jsDelivr, and `react-dom` has `mode: "published"`. Your `import "react"` gets jsDelivr's build. The published files of `react-dom` call `require("react")`. With published files for that call, the bundle has two copies of React, and a hook fails with `Cannot read properties of null (reading 'useState')`.

So a `require()` of a package gets a CommonJS view of the CDN build when both of these conditions apply:

1. An `import` of the same package and the same subpath gets a CDN build. The table above shows when that is. The `packages` entry of the package applies, and so does the [`resolvePackage`](#resolvepackage) hook.
2. The package is a shared package.

In any other case, a `require()` gets published files. With `mode: "published"` for the package, every request gets published files.

A CommonJS view is a small module that the plugin writes into the bundle, one for each CDN build. It loads the build and gives the `require()` the value that CommonJS code expects. The value depends on what the build exports:

| The CDN build exports                                                                                                                                                           | The `require()` gets                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A default object or function that has each other export as a property. This is the build of a CommonJS package, such as `react` or `minimist`. Its default is `module.exports`. | The default itself. It is the same object that `import React from "react"` gets.                                                                                                            |
| A default object or function, and names that the default does not have. This is the build of an ES module package, such as `clsx` or `preact/compat`.                           | The default, with each other export of the build readable on it. A property of the default wins over an export with the same name. `default` reads the default, and `__esModule` is `true`. |
| No default, as the build of `uuid`. Or a default that is not an object or a function.                                                                                           | The namespace of the build: an object with each export. `__esModule` is `true` on it.                                                                                                       |

Babel and TypeScript compile `import` statements to `require()` calls with helpers such as `_interopRequireDefault`, `__importDefault`, and `__importStar`. The helpers read `__esModule` to find the default. Code with these helpers works with each of the three values.

These rules apply:

- **A package that your own file requires is shared.** So `require("minimist")` in your own file gets the view of the build, in a browser build on esm.sh and on jsDelivr. To load the published files, set `mode: "published"` for the package.
- **The view and the build are one module for each build.** Each `require()` of the package gets the same view, and the view imports the build that your `import` gets. In esbuild's metafile, the view has the namespace `cdn-imports-commonjs-view` and the URL of the build as its path.
- **The version rule is the same.** A `require()` gets its exact version like any request, so it shares the version that your own import got. [Versions](#versions-1) describes the rule.
- **Only JavaScript has a view.** A `require()` of a path such as `pkg/data.json` loads the published file.
- **A package that is not shared keeps published files.** Two copies of a package without state do no harm, and published files are the exact code that a `require()` expects. If a CDN build in the bundle imports the same package, the plugin reports the two modes, as [`duplicates`](#duplicates) describes. A `versions` pin makes the package shared.
- **The order of requests can decide in one case.** The plugin decides when it resolves the `require()`. At that time it knows each pin, your `package.json`, and each peer dependency of the package that calls `require()`. A package can also become shared later in the build: a file of yours that esbuild reads later imports it, or the `package.json` of another published package declares it as a peer dependency. A `require()` that the plugin resolved before that time loaded published files, and the plugin reports the two modes. A `versions` pin for the package gives the same result in each order.
- **A build that fails still gets its replacement.** If the CDN cannot make the build, the plugin loads the published files in its place, as the next section describes. The view then gives the value of those files.
- **A build with a top-level `await` cannot have a view.** esbuild cannot give such a module to a `require()`, and it fails the build with an error. Set `mode: "published"` for the package.

#### When a CDN build fails

A CDN cannot build every package. In `auto` mode, the plugin then loads the published files of the package in place of the build, and the build reports a warning. The `auto` mode selected the build, so the plugin can select again.

The response of the CDN tells the plugin that a build failed:

| CDN           | A failed build                                                                                                    |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| jsDelivr      | Status 200 with a module that throws an error when the bundle runs. Status 500, 404, or 403 for a `/+esm` URL.    |
| esm.sh        | Status 500 or 404 for a build URL. A package whose entry is a JSON file, such as `spdx-license-ids`, answers 404. |
| esm.unpkg.com | Status 500 or 404.                                                                                                |

The plugin tries a request with status 500 three times before it counts as a failed build.

The plugin resolves the same import as published files: the same package, the same exact version, and the same subpath. [How imports resolve](#how-imports-resolve) describes how it selects the file. The module keeps the URL of the build as its ID, so every importer of the build gets the same published files. The warning names the CDN, the build, the reason that the CDN gives, and the file that is in the bundle:

```text
Published files replaced a CDN build that failed. esm.sh could not build https://esm.sh/spdx-license-ids@3.0.20?target=es2022: could not resolve build entry (HTTP 404). The bundle contains https://esm.sh/spdx-license-ids@3.0.20/index.json?raw=true in its place. Each build makes the failed request again. To request the published files from the start, add packages: { "spdx-license-ids": { mode: "published" } } to the plugin options.
```

The replacement has a cost: each build makes the failed request again, and it makes a request with status 500 three times. To make the choice firm, set the mode of the package. The plugin then requests the published files from the start, and the warning goes away:

```js
CDNImports({ packages: { "spdx-license-ids": { mode: "published" } } });
```

These rules apply:

- **`mode: "cdn-build"` turns the replacement off.** This applies to the global option, to an entry in `packages`, and to a `mode` that the [`resolvePackage`](#resolvepackage) hook returns. A failed build then fails the build with a load error. jsDelivr's module that throws stays in the bundle, and the build reports a warning that names jsDelivr's reason.
- **UNPKG has no replacement.** Its `auto` mode never requests a build. A build from esm.unpkg.com is always your own choice, so its failure stays.
- **Only a package request gets a replacement.** A build URL that you import in your own files does not, and a `url` that the hook returns does not. A file that a CDN build names by path, such as `/react@19.1.0/es2022/react.mjs`, does not either.
- **The plugin selects the published entry as for an `import`.** A `require()` of a shared package reads the build through a CommonJS view. If the build fails, the view gives the value of the published entry that replaced it.
- **The entry file can be in the bundle two times.** The replacement has the ID of the build. If a relative import in a file of the package reaches the same entry file by its own URL, esbuild loads that file a second time. The same occurs for a `require()` of a package that is not shared. The other files of the package are in the bundle one time. `mode: "published"` for the package prevents this.
- **A build that fails when it runs is not a failed build.** A CDN can answer status 200 with a build that does not work, as for a package with a native addon. The plugin cannot see that. Set `mode: "published"` for such a package.
- **If the published files fail too, the build fails.** One error names both failures:

```text
A CDN build failed, and published files could not replace it. jsDelivr could not build https://cdn.jsdelivr.net/npm/unfetch@5.0.0/+esm: Couldn't find the requested file (HTTP 404). Published files of unfetch@5.0.0: failed to load https://cdn.jsdelivr.net/npm/unfetch@5.0.0/index.mjs: 404
```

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

| Option             | Effect                                                                                                                                                                                                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exclude`          | Leaves matching imports in your own files to esbuild or to another plugin. It adds nothing to a CDN request.                                                                                                                                                                                                               |
| esbuild `external` | Leaves matching imports in the output bundle. An entry such as `react` also matches `react@19.1.0`, and an entry can match an `https://` import. A CDN build still bundles its own copy unless `build.external` lists the package too; on jsDelivr, which takes no `build`, return `external: true` from `resolvePackage`. |
| esbuild `packages` | With `packages: "external"`, the plugin leaves every package import to esbuild, which leaves it in the output bundle. The plugin requests nothing.                                                                                                                                                                         |
| esbuild `alias`    | Replaces one package with another, or with a file, in your own files and in packages. The plugin requests the target.                                                                                                                                                                                                      |
| `build.external`   | Asks the CDN not to put a dependency into its build. If the build still imports it, the plugin resolves it unless esbuild's `external` also lists it.                                                                                                                                                                      |
| `versions`         | Sets the version that the plugin requests for a package.                                                                                                                                                                                                                                                                   |
| `build.deps`       | Sets the versions of dependencies inside a CDN build.                                                                                                                                                                                                                                                                      |

### `versions`

A value is an exact version, a range, or a tag: `{ react: "19.1.0", preact: "^10.26.0", zod: "next" }`. A package without an entry uses the version in the import, then the range that the importer declares, then `latest`. For an import in a package, the importer is that package. For an import in your own files, the importer is your project, and [`packageJson`](#packagejson) sets where the plugin reads its ranges.

You do not need a pin to get one copy of a package. [Versions](#versions-1) describes how the plugin selects one exact version for each package. Use a pin when a build must get the same version each time, or set [`lockfile`](#lockfile) to keep the versions that a build got.

### `packageJson`

The plugin reads the versions of your own imports from the `package.json` of your project. An import in your own files with no version and no [`versions`](#versions) pin requests the range that this file declares for the package.

```json
{
  "dependencies": {
    "react": "^18.2.0"
  }
}
```

```js
// Requests react@^18.2.0. Without the entry in package.json, it requests react@latest.
import { createElement } from "react";
```

| Value            | Effect                                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true` (default) | The plugin uses the nearest `package.json` at or above the directory of the file that contains the import.                                                                                         |
| a path           | The plugin uses this `package.json` for all your files. The path names the file, or the directory that holds it. A relative path starts at esbuild's `absWorkingDir`, or at the current directory. |
| `false`          | The plugin reads no `package.json`.                                                                                                                                                                |

The plugin reads four fields in this order: `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies`. The first field that declares the package wins.

These rules apply:

- **The nearest file is the project.** With `true`, the search stops at the first `package.json` that it finds. If that file does not list the package, the import means `latest`. The plugin does not read a `package.json` above it. Node.js finds the `package.json` of a file in the same way. In a monorepo, each package therefore gets the versions of its own `package.json`. If the root file holds your versions, set `packageJson` to its path.
- **Some ranges count as not declared.** A CDN cannot resolve `workspace:`, `catalog:`, `file:`, `link:`, a git URL, an `http:` or `https:` URL, `*`, or an empty string. The plugin ignores such an entry and reads the next field.
- **An `npm:` alias names the real package.** With `"my-react": "npm:react@^18.2.0"`, the import `my-react` requests `react@^18.2.0`.
- **The range is not a pin.** It is the request of the imports in your own files only. A library gets the same version if the range of the library allows it, as [Versions](#versions-1) describes. A library whose range excludes that version gets a version of its own, and the plugin reports the two versions. Use [`versions`](#versions) to request one version for every importer.
- **A declared package is a shared package.** The plugin reports two versions of it, as [`duplicates`](#duplicates) describes.
- **A declared package can have the name of a Node builtin.** If the file declares `events` or `buffer`, an import of that name in a browser build means the npm package. [How imports resolve](#how-imports-resolve) describes this.
- **The plugin does not read `overrides` or `resolutions`.** It also does not read the lockfile of your package manager or the `node_modules` directory. The CDN selects the newest version that the range allows. That version can be newer than the version that you installed. To get one fixed version, pin an exact version in `versions`, or set [`lockfile`](#lockfile).

If the plugin finds no `package.json`, or cannot use the file that it finds, nothing is declared and each import means `latest`. This applies to `true` only. A file that the plugin cannot use is one that it cannot read, or one that does not contain a JSON object. Source from esbuild's `stdin` option has no directory unless you set `resolveDir`, so `true` reads no file for it. esbuild itself reads the `package.json` files above your files on disk, and it fails the build if one of them has a JSON syntax error.

If `packageJson` is a path and the plugin cannot use that file, the build fails when it starts. The error names the path:

```text
Cannot read the package.json that the "packageJson" option names: /projects/app/config/package.json. The file does not exist.
```

The plugin reads each `package.json` one time in a build. In watch and serve mode, each rebuild reads the files again. With `debug: true`, the plugin logs the file and the range for each import that gets its version from a `package.json`.

A CDN build of a library can name an exact version of a package on another major version than your range. For example, jsDelivr's build of `zustand@5.0.3` names `react@19.0.0`, and your `package.json` declares `"react": "^18.2.0"`. The plugin then reads the `package.json` of zustand. It declares the range `react@>=18.0.0`, and React 18 satisfies it. So zustand gets your React 18, and the bundle contains one React. [The version already in the build wins](#the-version-already-in-the-build-wins) describes this rule.

### `lockfile`

A lockfile is a file that keeps the exact version that each tag and range got. With `lockfile`, a later build uses that version and does not ask the CDN what the tag or range means. So a new release of a package does not change your bundle. The option is off by default.

```js
CDNImports({ lockfile: true });
```

| Value             | Effect                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `false` (default) | The plugin reads and writes no lockfile.                                                                                              |
| `true`            | The plugin uses `cdn-imports-lock.json` in esbuild's `absWorkingDir`, or in the current directory.                                    |
| a path            | The plugin uses this file. A relative path starts at esbuild's `absWorkingDir`, or at the current directory.                          |
| an object         | `{ path, frozen }`. The default of `path` is `cdn-imports-lock.json`. `frozen: true` is for CI, and [`frozen`](#frozen) describes it. |

This is the format of the file:

```json
{
  "lockfileVersion": 1,
  "packages": {
    "react@^19.1.0": "19.3.1",
    "zustand@latest": "5.1.0"
  }
}
```

A key is the name of a package, then `@`, then the tag or range that a request asked for. The value is the exact version that the request got. A key names no CDN, because the version that npm gives a tag or range is the same on each CDN. Commit the file to your repository.

These rules apply:

- **A tag or range gets an entry.** This applies to each request: an import in your own files, an import in a package, and a URL in a CDN build. A range that shares a version that the build already has gets an entry with that version. A request for an exact version gets no entry, because the plugin asks no CDN about it. A tag or range gets no entry if the CDN does not give its exact version.
- **An entry replaces the request to the CDN, and nothing else.** A `versions` pin, an exact version in an import, and a version that the build already has win over an entry. [Versions](#versions-1) lists the order. A pin that is a tag or range is a request for that tag or range, so it has an entry of its own.
- **The plugin reads the file when a build starts.** In watch and serve mode, it reads the file again for each rebuild.
- **The plugin writes the file when a build ends, and only if the build added an entry.** A build that adds nothing does not touch the file. A build that fails still writes its entries. The exception is a build that fails after a CDN gave no exact version for a tag or range: that build writes nothing.
- **The plugin adds entries and never removes one.** A build does not change an entry that it read when it started. To write, the plugin reads the file again, adds the entries of the build, and sorts the keys. An entry that another build wrote in the meantime stays in the file. If both builds added the same key, the entry of the build that writes last stays. The plugin writes a temporary file in the same directory and renames it, so no build reads half a file.
- **The file has no integrity hashes.** It holds versions only. The plugin does not detect a file that changed on the CDN after the lockfile was written.
- **Published files still need one `package.json`.** With an entry, the plugin requests the `package.json` of the exact version, because the entry fields are in it. For a CDN build, it requests no `package.json`.

Two builds in one process that share a lockfile write one after the other. Two processes that end at the same moment can overwrite each other. The next build then asks the CDN again for an entry that was lost.

To update one package, delete each entry whose key starts with the name of the package and `@`, such as `react@`. Then build again. To update all packages, delete the file. To select a version by hand, edit the value of an entry. The value must be an exact version.

This lockfile is not the lockfile of your package manager. The plugin does not read `package-lock.json`, `pnpm-lock.yaml`, or `yarn.lock`.

If the file exists but is not valid, the build fails when it starts. The file is not valid if it is not JSON, if `lockfileVersion` is not `1`, if `packages` is not an object, if a key is not a package name with a tag or range, or if a value is not an exact version. The error names the path and the reason:

```text
Cannot read the lockfile that the "lockfile" option names: /projects/app/cdn-imports-lock.json. "lockfileVersion" is 2, and this version of the plugin reads only 1.
```

A file that does not exist is not an error. It is a lockfile with no entries.

#### `frozen`

Use `frozen: true` in CI. The plugin then does not write the file, and it does not ask a CDN what a tag or range means. A tag or range without an entry is a build error on the import that requests it.

```js
CDNImports({ lockfile: { frozen: Boolean(process.env.CI) } });
```

```text
Missing entry in the frozen lockfile: "react@^19.1.0" is not in /projects/app/cdn-imports-lock.json. With "frozen" the plugin does not ask a CDN for the version of a tag or range. To add the entry, run the build once without "frozen".
```

To add the entry, run the build one time without `frozen`, and commit the file. If the file does not exist, each tag and range is a missing entry.

A request needs no entry if a `versions` pin, an exact version, or a version that the build already has answers it.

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

The settings of a package apply to every import of it: in your own files, in published files, and in URLs that a CDN build names. The file that imports a package does not change how the plugin requests it. The kind of the import can change it: a `require()` loads published files, unless the package is a shared package. [A `require()` of a shared package](#a-require-of-a-shared-package) describes it. To request a package in a way that depends on the importer, use [`resolvePackage`](#resolvepackage).

#### Different settings for one package

A package must have the same settings as the package that imports it. Here is an example. You build for the browser, and `react-dom/server` must be the Node build, because only that build has `renderToPipeableStream`. This entry alone does not work:

```js
// The bundle gets two copies of React, and a hook fails.
CDNImports({
  cdn: "esm",
  packages: { "react-dom": { build: { target: "node" } } },
});
```

A CDN build names its dependencies itself, with its own settings. esm.sh's Node build of `react-dom` imports the file `/react@19.1.0/node/react.mjs`, and the plugin uses that path as written. Your own `import "react"` gets React's build for `es2022`. So the bundle has one version of React from two builds. Give the shared package the same settings:

```js
CDNImports({
  cdn: "esm",
  packages: {
    "react-dom": { build: { target: "node" } },
    react: { build: { target: "node" } },
  },
});
```

The same applies to the version. A different `mode` needs no second entry for a shared package. Here is the example on jsDelivr, where the published files of `react-dom` must be in the bundle:

```js
// One entry. The bundle gets one React: jsDelivr's build.
CDNImports({
  cdn: "jsdelivr",
  packages: { "react-dom": { mode: "published" } },
});
```

The published files of `react-dom` call `require("react")`. React is a shared package, so that call uses the build that your own `import "react"` gets. [A `require()` of a shared package](#a-require-of-a-shared-package) describes this rule. To load React as published files too, add `react: { mode: "published" }`.

The plugin reports each case in which the bundle still has a package twice, and the report names the entry to add. The one exception is a shared package that a `packages` entry sends to another CDN than the packages that import it, such as `packages: { react: { cdn: "jsdelivr" } }` beside `cdn: "esm"`: the bundle then holds both CDNs' copies, and no report says so. Keep a shared package on the CDN of its importers. [`duplicates`](#duplicates) describes the reports.

| What differs                             | Report       | An entry that the report names                         |
| ---------------------------------------- | ------------ | ------------------------------------------------------ |
| `build`                                  | Two builds   | `packages: { "react": { build: { target: "node" } } }` |
| `mode`, for a package that is not shared | Two modes    | `packages: { "ms": { mode: "published" } }`            |
| The version                              | Two versions | `versions: { "react": "19.0.0" }`                      |

This is the report for the first example:

```text
Two builds of one package are in the bundle: react@19.1.0 built for es2022, which src/app.js imports, and built for node, which react-dom@19.1.0 imports. A package that keeps state, as React does for hooks, fails when it is loaded twice. A CDN build names the files of its dependencies itself, with its own build settings. To request one build everywhere, set packages: { "react": { build: { target: "node" } } } in the plugin options. If you need both builds, set duplicates: "ignore" to turn this report off.
```

### `resolvePackage`

`resolvePackage` is a hook: a function that the plugin calls for each package request. A package request is one import of an npm package. The hook gets the request and can change it. Use the hook for a decision that `versions` and `packages` cannot make, such as a decision that depends on the importer.

```js
CDNImports({
  cdn: "esm",
  // Request each package of one scope from jsDelivr.
  resolvePackage(request) {
    if (request.name.startsWith("@scope/")) {
      return { cdn: "jsdelivr" };
    }
  },
});
```

The plugin calls the hook for three kinds of request:

- An import of a package in your own files.
- An import of a package name in a module that the plugin loaded from a CDN, such as a published file.
- A URL in a CDN build that names a package, such as `/npm/react@19.0.0/+esm`.

The hook runs before the plugin selects the exact version and makes the plan. The plan is the CDN, the mode, and the build settings of one request. This is the order for one request:

1. `exclude`, for an import in your own files, and esbuild's `external` option. An import that one of them matches does not reach the hook.
2. The requested version: a `versions` pin, the version in the import, the range that the importer declares, then `latest`. [Versions](#versions-1) and [How imports resolve](#how-imports-resolve) describe this step for each kind of request.
3. The hook.
4. The exact version. [Versions](#versions-1) describes how the plugin selects it.
5. The plan, and then the request to the CDN.

What the hook returns wins over `packages`, `versions`, and the range in your `package.json`. If the hook returns nothing, the request stays as it is. The hook can be an `async` function. The plugin does not keep an answer of the hook. It calls the hook for each request, also when the build already has a version of the package.

The hook gets one object with these fields:

| Field      | Type                   | Value                                                                                                                                                 |
| ---------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`     | `string`               | The name of the package, such as `"react"`. For an `npm:` alias, this is the real package.                                                            |
| `version`  | `string`               | The requested version after step 2: an exact version, a range, or a tag such as `"latest"`.                                                           |
| `subpath`  | `string`               | The path after the package name, such as `"/hooks"`. The value is `""` for the package itself.                                                        |
| `kind`     | `string`               | The kind of the import, as esbuild names it: `"import-statement"`, `"require-call"`, `"dynamic-import"`, `"import-rule"`, and others.                 |
| `importer` | object                 | Who imports the package. The two forms are below.                                                                                                     |
| `settings` | `{ cdn, mode, build }` | The plan without the hook: the global options with the `packages` entry of the package. `mode` is the value that you set, so `"auto"` stays `"auto"`. |

`importer` has one of two forms:

- `{ type: "user-file", path }` is a file of yours. `path` is the name that esbuild has for the file. For a file on disk, it is the absolute path.
- `{ type: "cdn-module", url, package }` is a module from a CDN. `url` is the URL of the module. `package` is `{ name, version }` of the package that the module belongs to. The plugin reads it from the `package.json` of published files, or from the URL of the module. `package` is not set when the plugin does not know the package, as for a module on another host.

The hook returns an object with these fields. Each field is optional:

| Field      | Type                                   | Effect                                                                                                                                                                                                                                  |
| ---------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`  | `string`                               | The version to request: an exact version, a range, or a tag. The plugin then selects the exact version as for any request. It applies no `versions` pin to it, and it uses an exact version as written.                                 |
| `cdn`      | `"esm" \| "jsdelivr" \| "unpkg"`       | The CDN for this request.                                                                                                                                                                                                               |
| `mode`     | `"auto" \| "cdn-build" \| "published"` | The mode for this request. A `require()` gets no CDN build itself: it gets published files, or the view of the build for a shared package.                                                                                              |
| `build`    | object                                 | [Build settings](#build) for this request. The plugin merges them with `settings.build`, one setting at a time.                                                                                                                         |
| `url`      | `string`                               | The module is this URL, as written. It must be an absolute `http:` or `https:` URL, and it can name any host. The plugin selects no version, makes no plan, and reads no other field.                                                   |
| `external` | `boolean`                              | `true` leaves the import in the bundle as an external import, with the specifier as written. For a URL in a CDN build, the specifier is the package name and the subpath, such as `react/jsx-runtime`. The plugin reads no other field. |

This hook pins a package only when one library imports it:

```js
CDNImports({
  resolvePackage(request) {
    const { importer } = request;
    if (
      request.name === "react" &&
      importer.type === "cdn-module" &&
      importer.package?.name === "legacy-widgets"
    ) {
      return { version: "18.3.1" };
    }
  },
});
```

The hook has a cost. With `packages`, one package has one plan for every importer. The hook sees the importer, so it can request one package in two ways. The hook above gives the bundle two versions of React when your code imports React 19. The plugin does not prevent this. It reports two versions of a shared package, one version that is in the bundle as a CDN build and as published files, and one version from two builds, as [`duplicates`](#duplicates) describes. A hook that returns `mode: "published"` for one importer only causes the second of these reports. It does not report one package that comes from two CDNs.

The plugin checks what the hook returns with the rules of the options. These values are errors: a value that is not an object, an unknown `cdn` or `mode`, `build` for a request on jsDelivr, an unknown `build.target` or `build.bundle`, a `url` that is not an absolute `http:` or `https:` URL, and `url` together with `external: true`. Such a value is a build error on the import. An error that the hook throws is a build error on the import too:

```text
The "resolvePackage" hook returned an invalid value for react@latest: Unknown CDN name in the "cdn" field: "skypack". Use one of "esm", "jsdelivr", "unpkg".
```

```text
The "resolvePackage" hook threw an error for react@latest: the registry did not answer
```

These rules apply:

- **The hook decides for a `require()` too.** If the hook returns `mode: "published"` for a `require()`, that call loads published files, also for a shared package. If it returns `mode: "cdn-build"`, a `require()` of a shared package gets the [CommonJS view](#a-require-of-a-shared-package) of that build, with the `cdn` and the `build` settings that the hook returned. A `require()` of a package that is not shared gets published files in each mode.
- **The hook sees package requests only.** An import of a full URL in your own files is not a package request. A CDN build can also name a file of another package, and not the package. esm.sh's build of `react-dom` names React as `/react@19.1.0/es2022/react.mjs`. The plugin uses such a URL as written and does not call the hook for it. It records the version of that file for the [`duplicates`](#duplicates) report.
- **The pin rules run before the hook.** For a URL in a CDN build, a `versions` pin can cause a request in step 2: for the exact version of a pin that is a tag or a range, or for the `package.json` of the importing package. [How imports resolve](#how-imports-resolve) describes when. The plugin makes that request also when the hook then returns a `url`.
- **The request object is a copy.** A change that the hook makes to it has no effect. Only the returned object counts.

### `duplicates`

`duplicates` sets what the plugin does when the bundle contains a package twice. `"warn"` reports a build warning. `"error"` reports a build error, so the build fails. `"ignore"` reports nothing. The plugin reports each package one time in a build.

The plugin has three reports:

- **Two versions.** The build has two versions of a shared package. The report names the package, both versions, and who imports each version: a file of yours, or the importing package as `name@version`. It also names the pin that requests one version, such as `versions: { "react": "19.3.1" }`.
- **Two modes.** The build requests JavaScript of one version of a package as a CDN build and also as published files. The report names the package, who imports it, and who requires it. It also names the setting that gives one copy, such as `packages: { "ms": { mode: "published" } }`. A stylesheet or another file of the package that is not JavaScript does not count. A build that failed, and that published files replaced, counts as published files. The list below shows when this report still appears.
- **Two builds.** The bundle has one file of one version of a shared package from two CDN builds, such as React built for `es2022` and built for `node`. This occurs when a package has other `build` settings than the package that imports it. [Different settings for one package](#different-settings-for-one-package) has an example. The report names the package, both builds, who imports each build, and the `packages` entry that requests one build. The plugin reads the build from the path of a build file on esm.sh, and from the query of a module URL on esm.unpkg.com. jsDelivr has one build for each file, so it has no such report.

A `require()` of a shared package uses the CDN build that an `import` gets, so it causes no report. [A `require()` of a shared package](#a-require-of-a-shared-package) describes that rule. The report of two modes still appears in these cases:

- **A package that is not shared.** A CDN build in the bundle imports the package, and a published file calls `require()` for it. For example, jsDelivr's build of `debug` imports `ms`, and the published files of `humanize-ms` call `require("ms")`. The report then says `A require() of a package that is not shared loads published files`. Add the entry that the report names, or pin the package in `versions`. A pin makes the package shared, so the `require()` uses the build.
- **A package that became shared after its `require()` was resolved.** [A `require()` of a shared package](#a-require-of-a-shared-package) describes when the order of requests decides.
- **A [`resolvePackage`](#resolvepackage) hook that returns `mode: "published"` for one importer only.**
- **A build that failed beside a build that works.** Published files replace the build of one path of a package, and the build of another path of the same package is in the bundle.

A version also counts when no request asked for it. A CDN build can name a file of another package by path: esm.sh's build of `react-dom@19.1.0` imports `/react@19.1.0/es2022/react.mjs`. The plugin uses such a path as written, and it records the version of that file. If your code gets another version of React, the build reports the two versions. The pin in the report is the version in the path, because the plugin cannot change the path.

A shared package is a package that your code and a library must use as one instance, as React is. The plugin treats a package as shared in four cases:

- A file of yours imports the package, or a file of it. A `require()` in a file of yours counts as an import.
- The `package.json` of your project declares it. [`packageJson`](#packagejson) describes which file that is and which entries count.
- A package in the build declares it in `peerDependencies`. The plugin reads this from the `package.json` of a package that it requests as published files.
- `versions` has a pin for the package.

The plugin uses the same four cases to decide what a `require()` gets. The plugin does not report two versions or two builds of any other package. A dependency tree often contains two major versions of a small package, such as `ansi-styles` 4 beside 6. npm installs both in the same way, and each importer gets the version that it asked for. The report does not depend on the order of requests: if a package becomes shared after the build got two versions of it, the plugin reports it at that time.

This is the report of two versions:

```text
Two versions of one package are in the bundle: react@19.3.1, which src/app.js imports as react@latest, and react@18.3.1, which some-library@2.0.0 imports as react@^18.0.0. A package that keeps state, as React does for hooks, fails when it is loaded twice. To request one version everywhere, add versions: { "react": "18.3.1" } to the plugin options. If the importers need different versions, set duplicates: "ignore" to turn this report off.
```

The pin in the report is the version that the other package asked for, when one of the two importers is a file of yours. A pin always applies to your own imports, but it applies to a library's dependency only when the library allows the pin. If both importers are packages, the report names the newer version.

In two cases the plugin knows why the bundle has two versions: a `versions` pin that the range of a dependency excludes, and a CDN build that needs another major version than a pin. The warning for that case is then the report. It names the cause, and `duplicates` applies to it. A pinned package is a shared package, so with `"error"` the build fails when a pin cannot apply.

### `exclude`

The plugin does not resolve a package that `exclude` lists. esbuild resolves it, for example from the local `node_modules` directory. A plugin that comes after this one can resolve it too.

An entry is a package name, such as `react` or `@scope/pkg`. It applies to each import of that package in your own files, with or without a subpath. An entry can also be a name with a scheme, such as `virtual:config`. It then applies to the import of exactly that name. [Other plugins](#other-plugins) describes when you need this.

### `defaultLoader` and `relativeImportsHandler`

[Loaders](#loaders) describes `defaultLoader`. The plugin calls `relativeImportsHandler(args, build)` for each relative import in your own files. The callback returns what an esbuild `onResolve` callback returns.

### `network`

`network` sets which URLs the plugin can request. A build of your own code needs no setting. Set `hosts` in a [service that bundles code from its users](#use-in-a-service-that-bundles-code-from-its-users).

```js
CDNImports({ network: { hosts: "cdn" } });
```

| Setting     | Type                         | Default      | Effect                                     |
| ----------- | ---------------------------- | ------------ | ------------------------------------------ |
| `hosts`     | `"any" \| "cdn" \| string[]` | `"any"`      | The hosts that the plugin can request.     |
| `protocols` | `("https:" \| "http:")[]`    | `["https:"]` | The protocols that the plugin can request. |

`hosts` has three forms:

- `"any"` allows each host.
- `"cdn"` allows the hosts of the three CDNs: `esm.sh`, `cdn.jsdelivr.net`, `unpkg.com`, and `esm.unpkg.com`.
- A list allows the host names in it, such as `["esm.sh", "*.example.com"]`. A name must match exactly. An entry that starts with `*.` allows each name below that domain, and not the domain itself. A host name has no protocol, no port, and no path. An allowed host is allowed on each port.

These rules apply:

- **The plugin checks each request, not each import.** One function makes all requests of the plugin. So the rule holds for a module, a `package.json`, a file that a `package.json` or a CDN build names, a request for a file that an import names without its extension, and a `url` from the [`resolvePackage`](#resolvepackage) hook.
- **The plugin checks each step of a redirect.** It follows a redirect itself, and checks the next URL before it requests it. A redirect from an allowed host to another host is a build error, and so is a redirect from `https:` to `http:`. [`limits.maxRedirects`](#limits) sets the number of steps.
- **`http:` is off by default.** An import of an `http:` URL is a build error. To allow it, set `protocols: ["https:", "http:"]`.
- **A URL with a user name or a password is refused.** The plugin sends no credentials.
- **A refused request is a build error on the import.** The error names the URL, the host, and the setting. It contains no text of a response:

```text
Refused to request https://internal.example/config.json: the "network.hosts" option does not allow the host internal.example. It allows: esm.sh, cdn.jsdelivr.net, unpkg.com, esm.unpkg.com.
```

```text
Refused to follow a redirect from https://esm.sh/pkg@1.0.0?target=es2022 to http://10.0.0.5:8500/v1/kv/secret.json: the "network.protocols" option does not allow http: URLs. To allow them, set network: { protocols: ["https:", "http:"] } in the plugin options.
```

The plugin does not look at IP addresses. It compares the host name in a URL with the option. It does not inspect the address that a name resolves to, and it has no rule for private or loopback addresses. With `hosts: "any"`, a URL can name `127.0.0.1`, `169.254.169.254`, or any name that resolves to such an address, and the plugin requests it. A host name in your own list is requested whatever address it has. So `hosts: "cdn"`, or a list of hosts that you trust, is the control. A service must also restrict outgoing connections at the network level, for example with a firewall rule or an egress proxy.

`network` is about the requests of the plugin. It does not change what esbuild reads from disk for a relative import.

`CDNImports()` throws an error for a `hosts` value that is not one of the three forms, for an entry that is not a host name, for an unknown or empty `protocols` list, and for an unknown key.

### `limits`

`limits` sets how much one build can spend on requests. Each setting has a default that a build of real packages does not reach. Lower them in a [service that bundles code from its users](#use-in-a-service-that-bundles-code-from-its-users).

```js
CDNImports({ limits: { maxRequests: 500, buildTimeout: 60_000 } });
```

| Setting              | Type     | Default               | Effect                                                                                                                    |
| -------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `requestTimeout`     | `number` | `30000`               | The time in milliseconds for one attempt of one request: its redirects, the response headers, and the whole body.         |
| `buildTimeout`       | `number` | no limit              | The time in milliseconds for all requests of one build. After it, each request of the build fails.                        |
| `maxRequests`        | `number` | `10000`               | The requests of one build. Each attempt, each step of a redirect, and each request for a file that does not exist counts. |
| `maxResponseBytes`   | `number` | `104857600` (100 MiB) | The size of one response body in bytes. The plugin stops the download when the body is larger.                            |
| `maxTotalBytes`      | `number` | no limit              | The size of all response bodies of one build in bytes.                                                                    |
| `maxUrlLength`       | `number` | `8192`                | The length of a URL that the plugin requests, in characters.                                                              |
| `maxRedirects`       | `number` | `10`                  | The redirects that one request can follow. `0` follows no redirect.                                                       |
| `concurrentRequests` | `number` | `24`                  | The requests that one build makes at the same time.                                                                       |

These rules apply:

- **A limit belongs to one build.** Each build starts at zero. In watch and serve mode, each rebuild starts at zero too. Two builds in one process do not share a limit, and they do not share request slots. So one build whose requests get no answer does not stop another build.
- **A build that reaches a limit fails.** The error is a build error on the import. It names the URL, the limit, its value, and the setting that changes it:

```text
The request for https://files.example/chain/100.js reached the limit "limits.maxRequests" (100): the build has already made 100 requests. To change the limit, set "limits.maxRequests" in the plugin options.
```

- **`requestTimeout` is for one attempt.** The limit covers the time until the last byte of the body, so a response that never ends does not keep a build waiting. The plugin tries a request that takes too long one more time, and the second attempt gets the whole time again. So a host that sends nothing costs two times the limit for each URL, which is one minute with the default. A request that fails in another way gets up to three attempts, as [Loaders](#loaders) describes. All attempts of one request count together: three in all, and at most two that take too long.
- **`buildTimeout` is the deadline for all attempts.** After it, a request that is open ends, a request that waits fails, and the plugin makes no new attempt. `buildTimeout` does not stop esbuild itself. To stop a build, use `context.cancel()` of esbuild.
- **`context.cancel()` and `context.dispose()` wait for the open requests.** esbuild waits for each plugin callback to end, and it tells a plugin nothing about a cancel. So a request that gets no answer ends only at its limit: after two attempts of `requestTimeout`, one minute with the default, or at `buildTimeout`. Set `buildTimeout` to limit how long a cancel can take.
- **The plugin does not try a request again after a limit or a refused URL.** Only an overloaded CDN, a failed connection, and an attempt that takes too long get another attempt.
- **`maxRedirects: 0` follows no redirect.** An answer that is a redirect is then a build error that names the setting. Use it only with exact versions: each CDN answers a tag or a range, such as `react@latest`, with a redirect.
- **`maxResponseBytes` is checked while the body downloads.** A response whose `Content-Length` header names a larger body fails before the download. The size is the size after decompression.
- **`maxUrlLength` also applies to a file path from a `package.json`.** A pattern in `exports` can make a path of a megabyte from a short import. The plugin refuses such a path before it requests anything for it.
- **A value must be above 0.** `0`, a negative number, and a value that is not a number are errors when you call `CDNImports()`. The one exception is `maxRedirects`, which takes `0`. `Infinity` turns off `buildTimeout` and `maxTotalBytes`, which have no limit by default. The other limits take no `Infinity`. A count must be a whole number.

### `cache`

`cache` keeps the CDN answers that can never change, so that a rebuild or a later build does not request them again. By default the plugin keeps them in memory for one esbuild `build()` call, or for the life of one esbuild `context()` with all its rebuilds. In watch and serve mode, a rebuild then requests only what can change.

```js
// Also keep answers on disk, for later builds and for CI.
CDNImports({ cache: true });
```

| Value              | Memory | Disk                                                                           |
| ------------------ | ------ | ------------------------------------------------------------------------------ |
| not set            | yes    | no                                                                             |
| `false`            | no     | no                                                                             |
| `true`             | yes    | the default directory                                                          |
| a string           | yes    | that directory, relative to esbuild's `absWorkingDir` or the current directory |
| `{ dir, offline }` | yes    | `dir`, or the default directory                                                |

The default directory is `node_modules/.cache/esbuild-plugin-cdn-imports` in the working directory, when that `node_modules` directory exists. Otherwise it is `esbuild-plugin-cdn-imports` in `$XDG_CACHE_HOME`, or in `~/.cache`. The plugin never uses the system's temporary directory, because another user of the machine can write there.

These rules apply:

- **Only an answer that can never change is kept.** That is an answer with status 200 for a URL that names an exact version, such as `https://esm.sh/react@19.1.0?target=es2022` or `https://unpkg.com/react@19.1.0/package.json`, or an answer whose `cache-control` header says `immutable`.
- **Never kept:** an answer for a tag or a range, such as `react@latest/package.json`; a URL with no version; any status other than 200; a CDN build that failed, such as jsDelivr's 200 stub; and an answer whose `cache-control` header says `no-store`.
- **A 404 is not kept.** A version of a package never gains a file. But a CDN can answer 404 for a short time after a release, and the next build must then try again.
- **A tag or a range redirects to an exact version.** The plugin keeps that answer under the final URL only. The `package.json` that answers a tag is also kept as the `package.json` of the exact version that it names.
- **The [`lockfile`](#lockfile) keeps the rest.** The cache does not know what `latest` means tomorrow. With a lockfile and a warm cache, a build makes no request at all.
- **The options of the build apply to a kept answer.** If [`network`](#network) refuses its URL or the final URL after its redirects, the build fails as if it had requested it. A kept answer above `limits.maxResponseBytes` fails too, and it counts toward `limits.maxTotalBytes`. It does not count as a request for `maxRequests`.
- **Each entry is two files** in the subdirectory `v2`, named by the SHA-256 of the URL: the body, and a JSON file with the URL, the final URL, the content type, the size, and the SHA-256 of the body. The plugin writes each file under a temporary name and renames it. An entry whose body does not match its hash, or whose files are damaged, is a miss, and the next build replaces it. Builds and processes can share one directory.
- **The plugin removes nothing.** The directory grows with each new version. To clear it, delete the directory. Delete it too after a build behind a proxy or captive portal that answered with its own page: the cache keeps any answer with status 200 for an exact version.
- **A disk that cannot be written is no error.** The build reports one warning and keeps answers in memory only.
- **Set `debug: true`** to see each answer that comes from the cache, each miss, and each answer that the plugin keeps.

#### `offline`

Use `offline: true` in CI with a lockfile and a cache directory that CI restores. The plugin then makes no request. A URL that the cache does not hold is a build error that names it:

```js
CDNImports({
  lockfile: { frozen: Boolean(process.env.CI) },
  cache: { dir: ".cache/cdn", offline: Boolean(process.env.CI) },
});
```

```text
Refused to request https://esm.sh/react@19.1.0?target=es2022: the "cache.offline" option allows no network request, and the cache in /projects/app/.cache/cdn has no answer for this URL. Build once with the network to fill the cache. A tag or range needs an entry in the lockfile.
```

A tag or a range always needs the network, unless the lockfile has its entry. To fill the cache, build once without `offline`.

The cache does not protect against a CDN that serves other bytes for the same exact version. It keeps what the CDN sent the first time.

## Versions

An exact version is one published version, such as `19.3.1`. A tag such as `latest` and a range such as `^19.0.0` are not exact: a CDN decides what they mean, and its answer changes with each release.

The plugin gives each package request an exact version before it writes the URL of the request. This applies on every CDN, to CDN builds, and to published files. So no URL of a bundled module names a tag or a range. The rule is:

> One package gets one exact version in a build, unless two requests cannot share one.

An import in your own files requests a version in this order:

1. The [`versions`](#versions) pin of the package.
2. The version in the import, such as `import "react@19.0.0"`.
3. The range that the `package.json` of your project declares for the package. [`packageJson`](#packagejson) describes which file the plugin reads.
4. The tag `latest`.

Here is an example. The `package.json` declares `"ms": "^2.0.0"` and `"react": "^18.2.0"`, and the options are `versions: { ms: "2.1.3" }`:

```js
import ms from "ms"; // ms@2.1.3, from the pin
import { h } from "preact@10.26.9"; // preact@10.26.9, from the import
import { createElement } from "react"; // react@^18.2.0, from package.json
import { z } from "zod"; // zod@latest
```

The [`resolvePackage`](#resolvepackage) hook can replace what an import requests. A `version` that it returns wins over this order.

What an import requests can be a tag or a range. The plugin then selects the exact version of each request, also of a request in a package, in this order:

1. The [`versions`](#versions) pin of the package, where the pin applies. [How imports resolve](#how-imports-resolve) describes where it applies.
2. An exact version that you or a package author wrote, such as `import "react@19.0.0"` or `"dependencies": { "dep": "1.2.3" }`. The plugin uses it as written.
3. A version of the package that the build already has, if the request can share it. The next section describes this step.
4. The entry of the lockfile for the tag or range, if you set the [`lockfile`](#lockfile) option. The plugin then makes no request for the tag or range.
5. The answer of the CDN. The plugin requests `package.json` for the tag or range, such as `https://esm.sh/react@latest/package.json`, and reads its `version`. With a lockfile, the answer becomes a new entry.

If the CDN gives no `package.json` for a tag or range, or one without an exact version, the plugin keeps the tag or range in the URL and reports a warning.

Here is an example. Your code imports React and zustand. The options pin nothing, and your `package.json` declares neither package:

```js
import { createElement } from "react";
import { create } from "zustand";
```

1. `react` means the tag `latest`. The CDN answers with a version, for example `19.3.1`.
2. zustand imports React too. Each CDN writes that import in its own way in its build of zustand. esm.sh writes the range `react@>=18.0.0`. jsDelivr and esm.unpkg.com write the exact version that was the newest when they made the build, for example `react@19.0.0`.
3. The build already has React `19.3.1`. The range allows that version, and `19.0.0` has the same major version. So zustand gets React `19.3.1` too.

The bundle contains one React, and you did not pin it. If your `package.json` declares `"react": "^18.2.0"`, step 1 gets React `18.3.1`. On esm.sh, zustand's range allows that version. On jsDelivr and esm.unpkg.com, the build of zustand names React `19.0.0`, which is another major version. The plugin then reads the range that zustand declares, and that range allows `18.3.1` too. On each CDN the bundle contains one React, and it is the one that your project declares.

### The version already in the build wins

A request can share a version that the build already has in four cases:

- The request is a range, and the version satisfies it. `react@>=18.0.0` shares `19.3.1`.
- The request is a tag, and the same tag got that version earlier in the build.
- The request is an exact version in a URL that a CDN build names, and the version has the same major version. Below 1.0.0, it must have the same minor version. `react@19.0.0` in a jsDelivr build shares `19.3.1`.
- The request is an exact version in a URL that a CDN build names, the version has another major version, and the package that the build belongs to declares a range that the version satisfies. `react@19.0.0` in jsDelivr's build of zustand shares `18.3.1`, because zustand declares `react@>=18.0.0`.

The versions that the build already has include a version that came with a file path. If a CDN build names `/react@19.1.0/es2022/react.mjs`, a later request for `react@>=18.0.0` shares React `19.1.0`.

In the third and fourth case the CDN selected the exact version, at the time when it made the build. No author wrote it. That version can be older or newer than the version your code gets, and the version in the build wins in both cases. If the build has more than one version that the request can share, the request gets the highest.

A URL in a CDN build contains no range. The same major version is therefore an assumption, and the plugin uses it first because it needs no request. Only when the versions have different major versions does the plugin read the range. It requests the `package.json` of the package that the build belongs to, from the CDN of that build, and reads `optionalDependencies`, `dependencies`, and `peerDependencies`. This is one request for each such package in a build. The plugin makes no such request when the build has no version of the package yet, or has one with the same major version. If the plugin cannot read that `package.json`, or the file declares no range for the package, the request keeps its own version.

A request does not share a version that its importer does not allow. If your code gets React 19 and a library asks for `react@^18.0.0`, the bundle contains both. The same applies to a CDN build of a library that declares `preact@10.x` when your code gets Preact 11. The plugin reports them, because your code imports React, and that makes it a shared package. Two versions of a package that only libraries use as a regular dependency are normal, and the plugin does not report them. [`duplicates`](#duplicates) describes the report.

### The order of requests

The version that a package gets can depend on which request comes first. Here is an example. Two libraries import `dep`, and your code does not. One library asks for the range `dep@^1.2.0`. The CDN build of the other library names `dep@1.3.0`. If the range comes first, the CDN answers with the newest version, for example `1.9.0`, and both libraries get `1.9.0`. If the exact version comes first, both libraries get `1.3.0`.

Both orders give one copy of `dep`, but not the same version. esbuild reads the two libraries at the same time, so the order can change between builds. To get the same version in each build, pin the package: `versions: { dep: "1.9.0" }`.

A [lockfile](#lockfile) removes two causes of change without a pin:

- **A new release.** The lockfile keeps the answer of the CDN for each tag and range. After `dep@^1.2.0` got `1.9.0`, the plugin does not ask again. A new release such as `1.10.0` does not enter the build.
- **A range that comes first in one build and later in the next.** The lockfile also keeps the version that a range shared. Here is an example. One library asks for `dep@^1.2.0` and gets `1.9.0`. A second library asks for `dep@^1.0.0` and shares `1.9.0`. Both ranges get an entry. If the range of the second library comes first in a later build, it gets `1.9.0` from its entry. Without that entry, it gets the newest version at that time.

A lockfile does not remove the order from the example above. A version that the build already has wins over an entry, and an exact version in a URL of a CDN build has no entry. If `dep@1.3.0` comes first, both libraries get `1.3.0`, also when the lockfile has the entry `"dep@^1.2.0": "1.9.0"`. Only a pin gives the same version in both orders.

Without a lockfile, the plugin starts each build with no versions. With a lockfile, it starts each build with the entries of the file. In watch and serve mode, each rebuild selects the versions again, and reads your `package.json` and the lockfile again.

## How imports resolve

The plugin turns `import "preact"` into a URL in one of two ways. The [`mode`](#mode) of the package decides which one. Some imports in your own files never become a URL. This section describes them first.

**Files of your project.** A file of your project wins over a package of the same name. esbuild has rules that map a name that looks like a package to a file:

- tsconfig `paths` and `baseUrl`, such as `@app/util` for `./src/util.ts`.
- The `browser` field of your own `package.json`, when it maps a package to a file.
- A path in a stylesheet. In CSS, `@import "theme.css"` and `url(img/logo.png)` name the file beside the stylesheet first, and a package only when no such file exists.

esbuild applies these rules in its own resolver, which runs after the plugins. So the plugin asks that resolver about each import in your own files that looks like a package, before it requests anything. If esbuild finds a file, the plugin uses the file. A package in `node_modules`, or in a directory of esbuild's `nodePaths` option, is not a file of your project: the plugin requests it from the CDN. One case is different. If `node_modules` has a link to a directory of your project, as a package manager makes for a workspace package, esbuild follows the link. The package is then a file of your project, and the plugin uses it. With esbuild's `preserveSymlinks` option the path stays in `node_modules`, and the plugin requests the package from the CDN. The question reads your disk only. It needs a directory, so it is not asked for source from `stdin` without `resolveDir`.

**esbuild's `external`, `packages`, and `alias`.** esbuild reads these options after the plugins, so the plugin applies them itself:

- An import that esbuild's `external` option matches stays in the output as written, and the plugin requests nothing for it. This applies to a package, to a subpath, to a pattern with `*`, and to an `https://` URL. An entry names a package without a version. It also matches an import that has one: `external: ["react"]` keeps `import "react@19.1.0"` and `import "react@19.1.0/jsx-runtime"` in the output. The version rule applies to your own files.
- With `packages: "external"`, the plugin leaves every package import to esbuild. esbuild keeps each one in the output, and the plugin requests nothing. A relative import and an `https://` import are no package imports, so they are still bundled. A module that you import by URL can import a package by name; that import stays in the output too.
- `alias` replaces a package before any other rule. `alias: { react: "preact/compat" }` makes the plugin request `preact/compat` for `import "react"`, and `preact/compat/jsx-runtime` for `import "react/jsx-runtime"`, in your own files and in packages. If the target is a path of a file, esbuild resolves it.

**Runtime modules.** An import with a scheme, such as `cloudflare:email` or `bun:sqlite`, names a module of a runtime and not an npm package. The plugin leaves it external and reports a warning, in your own files and inside a package. No warning appears when esbuild's `external` option lists the import, or when the import is a Node builtin such as `node:fs`. esbuild itself resolves a `data:` URL. A `file:` URL is left to esbuild, which reports its own error.

**CDN build.** This is the default for an `import` in a browser build on esm.sh and on jsDelivr. The plugin requests the CDN's own package URL, such as `https://esm.sh/preact@10.26.9/hooks?target=es2022` or `https://cdn.jsdelivr.net/npm/preact@10.26.9/hooks/+esm`, and the CDN selects the entry file. A CDN build imports its dependencies through the same kind of URL. Your import of `preact` and a library's import of `preact` therefore name one module, and the bundle contains one copy. On every CDN, the plugin first replaces a tag or range such as `latest` or `^10` with an exact version, so the URL of a build never names a tag or a range. [Versions](#versions-1) describes how it selects that version.

The CDN selects the files of a build, so esbuild's `platform` and `conditions` must reach the CDN. The plugin sends them as the `target` and `conditions` of the [`build`](#build) option. jsDelivr accepts neither, which is why its `auto` mode uses published files for custom conditions.

**URLs in a CDN build.** A CDN build names other packages by URL, such as `/npm/react@19.0.0/+esm`, `/react@>=18.0.0?target=es2022`, or `https://esm.unpkg.com/react@19.3.1`. The plugin requests such a package like a bare import of it. It uses the package's own `cdn`, `mode`, and `build`. So your import of a package and a build's import of it name one module. The plugin selects the version in this order:

1. A `versions` pin, when the build's version allows the pin's major version (its minor version below 1.0.0). If the URL names an exact version of another major version, the plugin reads the range that the package of the build declares, as [Versions](#the-version-already-in-the-build-wins) describes. The pin applies when that range allows it. Otherwise the plugin keeps the build's version and reports a warning.
2. The version that `build.deps` names for the package.
3. The version in the URL.

That version is then a request like any other, and [Versions](#versions-1) applies to it. A library's build can import `react@>=18.0.0` or an older exact version such as `react@19.0.0`. Both share the React that the build already has, so the bundle contains one React with no pin.

If `build.external` lists the package and esbuild's `external` lists the bare import, the import stays external. The plugin uses these URLs as written: a build output path such as `/react@19.1.0/es2022/react.mjs`, a relative path, a published file, and esm.unpkg.com's replacements for Node builtins (`@jspm/core`).

esm.unpkg.com keeps one build for each path and ignores the settings of later requests. A stored build can import a package without your settings, at another version than `build.deps` names, or by URL although `build.external` lists it. The rules above correct those imports. The plugin cannot change the stored build: `dev: true` can still return a production build.

If a CDN cannot make a build, the plugin loads the published files in `auto` mode, as [When a CDN build fails](#when-a-cdn-build-fails) describes. With `mode: "cdn-build"`, the failure stays. jsDelivr then answers with a module that throws an error when the bundle runs, and the build reports a warning that names the module and jsDelivr's reason. Set `mode: "published"` for that package in `packages`.

A `require()` gets no CDN build itself, on every CDN. A `require()` of a shared package gets a CommonJS view of the build that an `import` of the package gets, so the bundle contains one copy. For example, `packages: { "react-dom": { mode: "published" } }` on jsDelivr gives one React: the published files of `react-dom` call `require("react")`, and that call uses jsDelivr's build of React. A `require()` of a package that is not shared loads published files. If a CDN build in the bundle imports the same package, the bundle contains two copies, and the plugin reports this. [A `require()` of a shared package](#a-require-of-a-shared-package) and [`duplicates`](#duplicates) describe both cases.

With `mode: "cdn-build"`, a Node build on esm.sh requests `?target=node`. Some of those builds do not work. The build of `vue@3.5.13` for Node has no named exports, so `import { ref } from "vue"` fails with `No matching export`. Use `auto` mode, or set `mode: "published"` for that package in `packages`.

esm.sh has no build for a package whose entry is a JSON file, such as `spdx-license-ids`. The request answers 404 for every target. In `auto` mode, the plugin loads the published file in place of the build. With `mode: "cdn-build"`, the `import` fails. Set `mode: "published"` for that package in `packages`, so that no build makes the failed request.

**Published files.** This is the default on UNPKG, for a `require()` of a package that is not shared, and for a Node build. On jsDelivr it also applies to builds with custom conditions. The plugin resolves the package like npm and a bundler do:

1. It picks the version: a `versions` pin, then the version in the import, then the range that the importing package declares, then `latest`. For an import in your own files, the range comes from the `package.json` of your project, as [`packageJson`](#packagejson) describes. A pin always applies to your own imports and to peer dependencies. For a package's regular dependency it applies when the declared range allows the pin's major version (its minor version below 1.0.0), as `^19.2.0` allows a pin of `19.1.0`. A package that needs another major version, as `^4.0.0` beside a pin of `6.2.1`, gets that version as well, with a warning. The plugin then selects the exact version, as [Versions](#versions-1) describes, and uses it in every file URL. A range shares a version that the build already has, so two ranges that allow one version share one module. The `package.json` that answers a tag or range is also the `package.json` of the exact version, so the plugin requests it one time.
2. It selects the entry from `exports`, or from the legacy fields, using esbuild's `platform`, `conditions`, and `mainFields`. Like esbuild, it reads `browser`, `module`, then `main` for a browser build, and `main` before `module` otherwise. A package with no entry field loads `index.js`.
3. On the browser platform it applies the `browser` field object. A file or module mapped to another file is replaced. One mapped to `false` becomes an empty module.
4. It resolves `#name` imports through the package's `imports` field.
5. If an import omits the extension or names a directory, such as `./utils`, `./source`, or `lodash/get`, it requests the candidates on the same host in order and uses the first file that exists. That file is downloaded once: the load step reuses the response. For `import` it tries `.js`, `.mjs`, and `.json`; for `require()` it tries `.js`, `.json`, `.node`, and `.cjs`; then the same extensions for `index` in that directory. A subpath that is a directory with its own `package.json`, such as `rxjs/operators`, uses the entry that file names. A name that ends in `.node` in JavaScript, such as `./env.node`, is requested as written first and then with these extensions, as Node.js does for `env.node.js`. Any other extension names its file exactly.
6. For a relative import in a TypeScript module (`.ts`, `.tsx`, `.mts`, or `.cts`), it uses the rules of TypeScript, as esbuild does for a file on disk. It tries `.ts` and `.tsx` before the extensions of step 5, also for `index` in a directory. For an import of `./impl.js` it requests that file first. If the file does not exist, it tries `./impl.ts` and then `./impl.tsx`. In the same way `.jsx` means `.ts` or `.tsx`, `.mjs` means `.mts`, and `.cjs` means `.cts`. An import in a JavaScript module has none of these candidates, so a JavaScript package costs no request more.
7. It passes the `sideEffects` field of the package on to esbuild. [Tree shaking](#tree-shaking) describes this.

Node builtins such as `fs` stay external. npm also has packages with a builtin's name, such as `events` and `buffer`. In a browser build, the name means the npm package when `versions` pins it or when the importer declares it as a dependency. For an import in a package, the importer is that package. For an import in your own files, the importer is your project: an entry in its `package.json` has this effect, in each of the four fields that [`packageJson`](#packagejson) reads. An import with the `node:` prefix always means the builtin, and a name in esbuild's `external` option stays external. In a Node build, the name always means the builtin. `require("events/")`, with a trailing slash, always means the npm package.

On jsDelivr, the plugin always requests a stylesheet or other non-JavaScript file such as `pkg/style.css` as a published file, because jsDelivr only builds JavaScript.

esm.sh builds every JavaScript path unless the request has `?raw`. In `published` mode on esm.sh, the plugin adds `?raw` to each file URL. A `package.json` request needs no `?raw`.

Published files of a package such as React choose their production or development build from `process.env.NODE_ENV`. esbuild sets it to `"development"` unless you minify, so set it yourself: `define: { "process.env.NODE_ENV": '"production"' }`. A CDN build already comes in production mode, so without that setting the same project can bundle React's development build on one CDN or mode and its production build on another.

esbuild cannot turn a `require()` of a Node builtin into an `import` in ESM output, so a Node bundle of CommonJS packages in `format: "esm"` fails at run time with `Dynamic require of "tty" is not supported`. This happens without the plugin too. Use `format: "cjs"`, or add a `createRequire` banner:

```js
banner: {
  js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
},
```

**Full URLs.** An import of an `https://` URL is loaded as written. Relative imports inside it resolve against the final response URL. The plugin reads no `package.json` for it, so `browser` and `imports` maps do not apply to that file. Two imports of a URL are not loaded: one that esbuild's `external` option matches, and a `url()` token in a stylesheet.

### Tree shaking

A package can declare `"sideEffects": false` in its `package.json`. That means: a file of the package has no effect when nothing uses its exports. esbuild then leaves such a file out of the bundle. esbuild reads the field only for a package on disk, so the plugin passes it on for each published file.

- `false` applies to every script of the package.
- A list names the files that do have side effects, such as `["./src/polyfill.js", "*.css"]`. A script that no entry matches has none. An entry can have `*`, `**`, and `?`. An entry with no slash matches a file in any directory.
- The plugin passes the field on for scripts only. An import of a stylesheet or of another file that is not a script stays in the bundle.
- A CDN build is one module that the CDN made. The plugin has no `package.json` for it, so a build gets no `sideEffects`. To get this kind of tree shaking for a package, set `mode: "published"` for it.

esbuild removes `import "pkg"`, an import with no names, when the package declares `"sideEffects": false`, and it reports its warning `ignored-bare-import`. It does the same for a package on disk. One difference exists. A package can have such an import of one of its own files, as `@emotion/react` and `xstate` have. For a package in `node_modules` esbuild hides the warning. A module from a CDN is not in `node_modules`, so the build reports it. The bundle is the same in both cases. To silence the warning, set esbuild's `logOverride: { "ignored-bare-import": "silent" }`.

### Stylesheets

esbuild bundles CSS: an `@import` rule and a `url()` token are imports. These rules apply to a stylesheet from a CDN:

- A path with no `./`, such as `url(fonts/a.woff2)` or `@import "base.css"`, is a relative URL in CSS. The plugin requests the file beside the stylesheet. If the CDN has no such file, the path names a package. If the package of the stylesheet declares a dependency with the name of the first part of the path, the path names that package, and the plugin makes no request for a relative file.
- `url(#name)` names an element of the document. It stays as written.
- A `url()` token with an absolute URL, such as `url(https://example.com/a.png)` or `url(//example.com/a.png)`, stays as written, as in esbuild alone. This also applies to your own stylesheets. An `@import` of an absolute URL is bundled.
- A file that a `url()` names needs a loader, such as `loader: { ".woff2": "file" }`. [Loaders](#loaders) describes this.

### Other plugins

esbuild asks the plugins in the order of the `plugins` list, and the first answer wins. This plugin answers for every import that is not a relative path. So a plugin that comes after it does not get these imports:

- A name that looks like a package, such as `app-config`. The plugin requests it from the CDN.
- A name with a scheme, such as `virtual:config`. The plugin leaves it external, with a warning.

If another plugin provides a module with such a name, register that plugin before this one:

```js
plugins: [virtualModules(), CDNImports()],
```

If you cannot change the order, list the name in [`exclude`](#exclude): `exclude: ["app-config", "virtual:config"]`. The plugin then leaves the import to the plugins after it.

One case needs neither. A plugin that maps a name to a file on disk works in each position, because the plugin asks esbuild and the plugins after it whether a name is a [file of your project](#how-imports-resolve).

Use one `CDNImports()` in a build. Two instances share esbuild's `cdn-imports` namespace, so the first one loads every CDN module, also those that the second one resolved, with its own `network`, `limits`, `cache`, and loaders. To send some packages elsewhere, use [`packages`](#packages) or [`resolvePackage`](#resolvepackage) in the one instance.

## Loaders

Each request names the plugin in its `User-Agent` header, `esbuild-plugin-cdn-imports`. esm.sh answers by that header: to Node's own `fetch` it serves a JSON file as a JavaScript module, which a bundler cannot read as JSON.

A module from a CDN has no directory on your disk. A dynamic `require("./" + name)` in it is a build error, as esbuild gives for such a `require()` that it cannot expand. The plugin never lets esbuild look for the files of such a `require()` in your working directory.

The plugin chooses the esbuild loader for each downloaded module from the final response URL:

1. The `type` attribute of the import. `import data from "https://example.com/settings" with { type: "json" }` uses the JSON loader, whatever the URL and the content type are.
2. esbuild's `loader` option, by file extension. For example, `loader: { ".wasm": "file" }` emits a remote `.wasm` file as an asset.
3. esbuild's defaults: `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.mts`, `.cts`, `.tsx`, `.json`, `.css`, `.module.css`, and `.txt`.
4. For any other URL, the plugin's `defaultLoader` option if you set it.
5. Otherwise the response content type: JSON and CSS use their loaders, and everything else is JavaScript.

**Extensions with more than one part.** As in esbuild, the longest extension that has a loader wins. `button.module.css` uses the `local-css` loader, which is esbuild's default for `.module.css`, and `style.css` uses the `css` loader. An entry of the `loader` option can have more than one part too: `loader: { ".module.css": "css" }`.

**A file with no loader.** esbuild has no loader for a font, an image, or a `.wasm` file unless you set one. Without one, the build fails with an error that names the URL, the extension, and the option:

```text
No loader is configured for ".woff2" files: https://unpkg.com/katex@0.16.11/dist/fonts/KaTeX_AMS-Regular.woff2. Set a loader for the extension in esbuild's "loader" option, such as loader: { ".woff2": "file" }, or set the plugin's "defaultLoader" option.
```

The plugin reports this error in two cases. The URL has the extension of a file type that is no script: `.wasm`, `.node`, `.md`, `.html`, `.vue`, `.svelte`, `.astro`, an image, or a font. Or the URL has another extension, and the content type is that of an image, a font, audio, video, or binary data. A URL with no extension keeps rule 5. So does a URL whose last part has a dot but names no file type, such as the module `util.inspect`.

**Files that esbuild emits.** With the `file` and `copy` loaders esbuild writes the file to the output directory, and with the `dataurl` loader it puts the file into the bundle. esbuild takes the name of the file, and the type of the data URL, from the module ID. The module ID is the URL by which esbuild knows a module, for example in the metafile. The plugin therefore gives such a module an ID with no query: the URL of the file without `?target=es2022` or `?raw=true`. The emitted file is named `logo-<hash>.svg`, and an SVG gets the type `image/svg+xml`. A query or fragment that the import itself has stays behind the name where the bundle refers to the file, as esbuild keeps it for a file on disk: `url(./font.woff2?v=3#iefix)` becomes `url(./font-<hash>.woff2?v=3#iefix)`. The plugin still sends the query to the CDN. It never sends a fragment. `assetNames` and `publicPath` apply as for a local file. `[dir]` is empty, because a CDN module is in no directory of your project.

In watch and serve mode, each rebuild asks the CDN again what a tag such as `latest` resolves to. With a [lockfile](#lockfile), a rebuild asks only for a tag or range that has no entry.

A request that fails with status 429, 500, 502, 503, or 504, or with a connection error, is tried up to three times. esm.sh sometimes answers 500 (`Storage error, please try again`) for a build file that it serves a second later.

## Checks that are always on

These checks have no option. They apply to each build.

- **An import of a package names that package, a version, and a file of it.** A package import whose version or subpath has a `..` segment, a backslash, an encoded dot or slash (`%2e`, `%2f`, `%5c`), a `?`, a `#`, or a control character is a build error on that import. Such text can make a URL that names another package or another path on the CDN. To request a URL with a query, import the full URL. To send build settings to a CDN, use the [`build`](#build) option. The check runs in front of the [`resolvePackage`](#resolvepackage) hook, so the hook is asked only for a request that stays in its package. Two imports in your own files are no package imports, and the check does not apply to them. One is an import that esbuild maps to a [file of your project](#how-imports-resolve), such as `url(img/logo.png?v=3)` in a stylesheet. The other is a specifier with such a character in the package name itself, such as `dep?worker`: the plugin leaves it to esbuild and to the plugins after it, and requests nothing.

```text
Cannot import "react@19.1.0?dev": the version "19.1.0?dev" has a "?". An import of a package names that package, a version, and a file of it, and nothing else. To request a URL with a query, import the full URL, such as "https://esm.sh/react@19.1.0?dev". To send build settings to the CDN, use the "build" option.
```

- **An import that esbuild's `alias` option replaces stays in the target of the alias.** esbuild puts the part of an import behind the alias key behind the target as written, and it resolves the result in your working directory. For an import in a package, the plugin checks that part like the subpath of a package import. So `react/../../secret.txt` in a module from a CDN is a build error, whatever the alias of `react` is.
- **A file that a `package.json` names is a file of that package.** A target in `exports`, `imports`, `main`, `module`, `browser`, or a nested `package.json` that leaves the package root, or that names another host, is a build error. Node rejects such a target in `exports` and `imports` too.
- **A `package.json` is a JSON object.** If a CDN answers a `package.json` request with status 200 and a body that is not a JSON object, the import fails with an error that names the package and the URL. A request that gets no `package.json`, such as a 404, is not such an answer. The plugin then reports a warning and goes on, as [Versions](#versions-1) describes for a tag or range.
- **Messages hold no control characters.** A warning or an error can quote text from a package or from a CDN. The plugin writes each control character in such a text as `\u{…}`, so that a terminal does not run it as an escape sequence.
- **The lockfile holds no key with a control character.** The plugin does not store such a key, and a lockfile that has one is not valid.

## Use in a service that bundles code from its users

A playground, a REPL, or a "run this snippet" service bundles source that its users wrote. The source is then not trusted. The plugin runs inside the network of the service, and the bundle and the build errors go back to the user. Without the settings below, an import in that source can make the server request a host that only the server can reach, and can make it spend memory, time, and requests without a limit.

This is a complete configuration:

```js
import { build } from "esbuild";
import { CDNImports } from "esbuild-plugin-cdn-imports";

export async function bundleUserCode(source) {
  const result = await build({
    // No resolveDir: esbuild then reads no file from disk for an import in the source.
    stdin: { contents: source, loader: "tsx", sourcefile: "user-code.tsx" },
    bundle: true,
    write: false,
    format: "esm",
    logLevel: "silent",
    plugins: [
      CDNImports({
        cdn: "esm",
        // The package.json of the service is not the project of the user.
        packageJson: false,
        // Only the hosts of the three CDNs, and https: only.
        network: { hosts: "cdn" },
        limits: {
          requestTimeout: 15_000,
          buildTimeout: 60_000,
          maxRequests: 1_000,
          maxResponseBytes: 5 * 1024 * 1024,
          maxTotalBytes: 50 * 1024 * 1024,
        },
      }),
    ],
  });
  return result.outputFiles[0].text;
}
```

These rules apply:

- **Set `network.hosts`.** Use `"cdn"`, or a list of the hosts that you serve packages from. This is the control for what the server requests. The default, `"any"`, lets the source name any host. [`network`](#network) describes the option. Keep the default of `protocols`.
- **Restrict outgoing connections at the network level too.** The plugin compares host names. It does not inspect the address that a name resolves to. A firewall rule or an egress proxy that allows only the CDN hosts covers what a host name cannot.
- **Set `limits`.** The defaults are for a build of your own code. Choose values for the largest build that your service accepts. [`limits`](#limits) describes each setting.
- **Set `packageJson: false`.** With the default, the plugin reads the nearest `package.json` at or above the directory of the source. In a service that is the `package.json` of the service, and its ranges then select the versions of the user's imports.
- **Do not set `lockfile`.** The lockfile is a file that builds write. A build of one user would write entries that the build of another user reads.
- **Decide how long an esbuild context lives.** The memory cache of [`cache`](#cache) keeps each answer for one `build()` call, or for the life of one esbuild `context()`, and it never removes one. Create the plugin for each build, as the example does, or set `cache: false` for an instance that serves many builds.
- **A disk cache can serve all users.** It keeps only answers that can never change, and each build checks a kept answer against its own `network` and `limits`. It grows with each new package version, so give it a disk of its own and delete it from time to time.
- **Give esbuild the source through `stdin` without a `resolveDir`.** The plugin leaves a relative import, and an import that is no package name, to esbuild. With a `resolveDir`, or with an entry point on disk, esbuild reads those files from the disk of the service.
- **Do not set esbuild's `alias` to a file path.** esbuild resolves the target of an alias in the working directory of the service, also for source from `stdin`. With `alias: { config: "./config" }`, the source of a user can import `config/../../secret.txt`, and esbuild reads that file. This is esbuild's own rule, with the plugin and without it. An alias that names a package, such as `react: "preact/compat"`, is safe: the plugin checks the import.
- **Do not use `resolvePackage` as a filter for requests.** The hook sees package requests only. A URL import, a file that a CDN build names by path, and a relative import do not reach it. `network.hosts` is the filter. If the hook returns a `url`, that URL is checked like any other request. `importer.package` is the `name` of a `package.json` that a CDN served, and the plugin does not verify it.
- **Decide what a user sees of a build error.** esbuild quotes the line of a module that does not parse. With `hosts: "cdn"`, that line is from a CDN.
- **Keep `debug` off.** The debug log prints each URL and each answer of the hook.
- **Limit the build process itself.** esbuild parses each module that the plugin downloads. The options of the plugin do not limit the memory and the time of esbuild. Run the build with a limit on both, and stop a build with `context.cancel()` of esbuild. Set `buildTimeout` too: a cancel waits for the open requests of the plugin.

The plugin is not a sandbox. It bundles code and does not run it. The bundle is still code from the user and from npm packages, so run it only where such code can do no harm.

## Development and releases

`src/index.ts` is the public entry: `CDNImports` and the option types. Everything else is in `src/core/`. Each module imports another by its path below `core/`, such as `import { createCdnFetcher } from "#core/network/fetch"`, through the `imports` field of `package.json`, so no import depends on where the importing file sits. The build bundles every module, so the published package does not use the field.

| Path                   | Holds                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `src/core/context.ts`  | The state of one plugin instance and of one build                                               |
| `src/core/messages.ts` | The errors and warnings of the plugin, and their text in a safe form                            |
| `src/core/options.ts`  | The option types and their defaults                                                             |
| `src/core/validate.ts` | The checks of the options that several parts read                                               |
| `src/core/providers/`  | One module for each CDN, the `CdnProvider` interface in `cdn.ts`, and the registry              |
| `src/core/network/`    | The fetcher, the `network` and `limits` options, and the response cache                         |
| `src/core/resolve/`    | Each resolve step: imports in your files, imports in CDN modules, packages, and published files |
| `src/core/load/`       | Each load step: a fetched module, its loader, and the CommonJS view of a shared package         |
| `src/core/packages/`   | What a `package.json` says: entries, manifests, the importer, and your project's `package.json` |
| `src/core/versions/`   | The version rule, the lockfile, and the reports of a package that is in the bundle twice        |

The modules are split by the question each one answers:

| Question                                                           | Module                                                                                                               |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| What does an import in my own file resolve to?                     | `src/core/resolve/source-import.ts`, with `src/core/resolve/project-file.ts` for names that are files of the project |
| What does an import inside a downloaded module resolve to?         | `src/core/resolve/cdn-import.ts`, including esbuild's `alias` option for such imports                                |
| How do I read and check an import string?                          | `src/core/resolve/specifier.ts`                                                                                      |
| Which options exist, and which values are valid?                   | `src/core/options.ts`, `src/core/validate.ts`, and the module of each feature for its own option                     |
| Which CDN, mode, and build settings does a package get?            | `src/core/resolve/plan.ts`, which asks the provider                                                                  |
| Which URL does a package request become?                           | `src/core/resolve/npm-package.ts`                                                                                    |
| How is the `resolvePackage` hook asked, and its answer checked?    | `src/core/resolve/plan.ts`, `src/core/validate.ts`                                                                   |
| How is a `package.json` fetched and read?                          | `src/core/packages/manifest.ts`                                                                                      |
| Which file of a published package does an import mean?             | `src/core/resolve/published-package.ts`, `src/core/packages/entries.ts`, `src/core/resolve/file-probe.ts`            |
| Which exact version does a package request get?                    | `src/core/versions/resolve.ts`, `src/core/versions/ranges.ts`                                                        |
| How is the lockfile read, checked, and written?                    | `src/core/versions/lockfile.ts`                                                                                      |
| Which range does the project's `package.json` declare?             | `src/core/packages/project.ts`                                                                                       |
| When does the plugin report a package that is in the bundle twice? | `src/core/versions/duplicates.ts`, `src/core/packages/importer.ts`                                                   |
| How is a module fetched, and which loader does it get?             | `src/core/network/fetch.ts`, `src/core/load/module-loader.ts`, `src/core/load/select-loader.ts`                      |
| What replaces a CDN build that the CDN cannot make?                | `src/core/load/module-loader.ts`                                                                                     |
| What does a `require()` of a shared package get?                   | `src/core/load/commonjs-view.ts`, with the rule in `src/core/resolve/npm-package.ts`                                 |
| How does esbuild's `alias` option apply in my own files?           | `src/core/resolve/alias.ts`                                                                                          |
| Which URLs can the plugin request, and how much can a build spend? | `src/core/network/policy.ts`, `src/core/network/limits.ts`, `src/core/network/fetch.ts`                              |
| Which answers are kept, and where?                                 | `src/core/network/cache.ts`                                                                                          |
| How does an error or a warning reach the user in a safe form?      | `src/core/messages.ts`                                                                                               |

Everything that is specific to one CDN lives in one module, behind the `CdnProvider` interface in `src/core/providers/cdn.ts`:

| Module                           | Holds                                                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/core/providers/jsdelivr.ts` | When jsDelivr builds a `+esm` module, how to write and read its build URLs, and how to recognise a failed build |
| `src/core/providers/esm-sh.ts`   | esm.sh package URLs and build file paths with their build settings, the `?raw` mark, and failed builds          |
| `src/core/providers/unpkg.ts`    | esm.unpkg.com package URLs with their build settings, its replacements for Node builtins, and failed builds     |

To support another CDN, write one such module and register it in `src/core/providers/registry.ts`.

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
