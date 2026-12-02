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
      // Available cdns: "esm", "unpkg", "jsdelivr", "skypack"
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

## Development and releases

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
