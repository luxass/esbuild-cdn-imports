# esbuild-plugin-cdn-imports

Bundle npm packages and HTTP modules from a CDN with esbuild. The plugin runs in Node.js 22 or later. It can produce browser or Node.js bundles.

## Usage

```sh
npm install -D esbuild esbuild-plugin-cdn-imports
```

```ts
import { build } from "esbuild";
import { CDNImports } from "esbuild-plugin-cdn-imports";

await build({
  entryPoints: ["src/app.ts"],
  outfile: "dist/app.js",
  bundle: true,
  platform: "browser",
  plugins: [CDNImports({ cdn: "esm", versions: { react: "19.2.0" } })],
});
```

Pin versions with `versions` or in the module specifier (`react@19.2.0`). Unpinned packages resolve to `latest`. Explicit versions take priority over `versions`. Scoped packages and subpaths work the same way: `@scope/package@1.2.3/subpath`.

| `cdn`           | Browser bundle                                                                   | Node.js bundle                                                                                      |
| --------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `esm` (default) | esm.sh with `target=es2022`                                                      | esm.sh with `target=node`                                                                           |
| `jsdelivr`      | jsDelivr `/+esm` by default; set `useJsdelivrEsm: false` to use published files  | Published files from jsDelivr                                                                       |
| `unpkg`         | Published files from UNPKG by default; set `useUnpkgEsm: true` for esm.unpkg.com | Published files from UNPKG by default; set `useUnpkgEsm: true` for esm.unpkg.com with `target=node` |

Published files use `package.json` exports and legacy entry fields. The plugin honors the build platform, import versus require, and custom export conditions. It resolves relative imports from the final URL after redirects. A missing file reports its URL rather than silently switching providers. If a browser package needs custom `browser` field mappings or CDN-specific transforms, use a transformed provider or bundle that package locally.

Use `exclude: ["some-package"]` for packages that esbuild should handle locally. When a remote module imports an excluded package, the plugin leaves that import external. esbuild's `external` patterns also apply. Node built-ins remain external in Node bundles; browser builds do not inject Node polyfills. Use esbuild's `loader` option to override how remote file extensions are loaded.

The `fetch` option accepts a fetch implementation for proxying and tests. The default uses the host's global `fetch`; it does not change proxy or redirect settings. Build only from CDN URLs and npm packages you trust. Pin your build inputs if you need reproducible output.

## Tests

`pnpm test` uses real esbuild builds with deterministic CDNs and a loopback HTTP server. The tests cover platform-specific exports, raw and transformed modules, redirects, failures, external imports, and cache behavior. CI does not depend on live CDNs.

To check the live providers, use Node.js 24 or later and run `env NODE_USE_ENV_PROXY=1 pnpm test:live` with `HTTPS_PROXY` set. The suite rejects configurations that bypass the proxy for a CDN. On GitHub, dispatch **Live CDN smoke tests** manually after setting the `CDN_HTTPS_PROXY` repository secret. This suite is not required for PRs.

## Releases

The shared release workflow stages the npm package before it tags a release. Before the first dispatch, configure the `npm-registry` and `release-approval` GitHub environments. Restrict both to the default branch and require a reviewer. Set up npm trusted publishing for this repository, `release.yaml`, and the `npm-registry` environment. Allow staging on npm, not direct publishing.

Commit the next package version to `main`, then dispatch **Release** from `main`. Follow the approval links in the run summary. Do not push a release tag by hand. See the [shared release workflow setup](https://github.com/luxass/shared-workflows/blob/v0.17.1/.github/workflows/reusable-release-npm-staged.md) for the full setup.

## License

MIT
