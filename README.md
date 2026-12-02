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

The `esm.unpkg.com` live test is opt-in. If your proxy permits that host, run `env TEST_ESM_UNPKG=1 pnpm exec vitest run test/unpkg/request-options.test.ts`. The offline suite checks its request URL without needing access to that host.

## Development and releases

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
