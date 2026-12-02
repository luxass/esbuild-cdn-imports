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

## License

MIT
