const normalizeCss = {
  provider: "jsdelivr-raw",
  source: 'import "https://cdn.jsdelivr.net/npm/normalize.css@8.0.1/normalize.css";',
  inputs: [/cdn\.jsdelivr\.net\/npm\/normalize\.css@8\.0\.1\/normalize\.css$/u],
  assets: [
    {
      path: /(?:^|[/\\])entry\.css$/u,
      text: /\bhtml\s*\{[^}]*\bline-height:\s*1\.15\b/u,
    },
  ],
};

const sqlWasm = {
  provider: "jsdelivr-raw",
  source: `
    import wasmUrl from "https://cdn.jsdelivr.net/npm/sql.js@1.13.0/dist/sql-wasm.wasm";
    globalThis.wasmAssetUrl = wasmUrl;
  `,
  inputs: [/cdn\.jsdelivr\.net\/npm\/sql\.js@1\.13\.0\/dist\/sql-wasm\.wasm$/u],
  assets: [
    { path: /(?:^|[/\\])sql-wasm-[A-Z0-9]+\.wasm$/u, header: "0061736d01000000" },
    { path: /(?:^|[/\\])entry\.js$/u, text: /\.\/sql-wasm-[A-Z0-9]+\.wasm\b/u },
  ],
};

/** Pinned CDN inputs that exercise remote loaders and emitted files in a packed consumer. */
export const assetCases = [
  {
    id: "json-query",
    provider: "unpkg-raw",
    source: `
      import manifest from "https://unpkg.com/is-number@7.0.0/package.json?probe=1";
      globalThis.smokeResult = [manifest.name, manifest.version];
    `,
    expected: ["is-number", "7.0.0"],
    inputs: [/unpkg\.com\/is-number@7\.0\.0\/package\.json\?probe=1$/u],
  },
  {
    id: "json-query-jsdelivr",
    provider: "jsdelivr-raw",
    source: `
      import manifest from "https://cdn.jsdelivr.net/npm/is-number@7.0.0/package.json?probe=1";
      globalThis.smokeResult = [manifest.name, manifest.version];
    `,
    expected: ["is-number", "7.0.0"],
    inputs: [/cdn\.jsdelivr\.net\/npm\/is-number@7\.0\.0\/package\.json\?probe=1$/u],
  },
  {
    id: "css-esbuild-map",
    ...normalizeCss,
    buildOptions: { loader: { ".css": "css" } },
    issue:
      "The plugin ignores esbuild's .css loader map and parses the CDN stylesheet as JavaScript.",
  },
  {
    id: "css-plugin-loader",
    ...normalizeCss,
    pluginOptions: { defaultLoader: "css" },
  },
  {
    id: "typescript",
    provider: "jsdelivr-raw",
    source: `
      import { Subscribable } from "https://cdn.jsdelivr.net/npm/@tanstack/query-core@5.66.0/src/subscribable.ts";
      const subscribable = new Subscribable();
      const before = subscribable.hasListeners();
      const unsubscribe = subscribable.subscribe(() => {});
      const during = subscribable.hasListeners();
      unsubscribe();
      globalThis.smokeResult = [before, during, subscribable.hasListeners()];
    `,
    expected: [false, true, false],
    inputs: [/cdn\.jsdelivr\.net\/npm\/@tanstack\/query-core@5\.66\.0\/src\/subscribable\.ts$/u],
  },
  {
    id: "tsx",
    provider: "unpkg-raw",
    source: `
      export { QueryErrorResetBoundary } from "https://unpkg.com/@tanstack/react-query@5.66.0/src/QueryErrorResetBoundary.tsx";
    `,
    buildOptions: { format: "esm", jsx: "transform", external: ["react"] },
    externalImports: ["react"],
    inputs: [/unpkg\.com\/@tanstack\/react-query@5\.66\.0\/src\/QueryErrorResetBoundary\.tsx$/u],
    assets: [{ path: /(?:^|[/\\])entry\.js$/u, text: /\bReact\.createElement\(/u }],
  },
  {
    id: "mjs",
    provider: "unpkg-raw",
    source: `
      import { dequal } from "https://unpkg.com/dequal@2.0.3/dist/index.mjs";
      globalThis.smokeResult = [dequal([1, 2], [1, 2]), dequal([1, 2], [2, 1])];
    `,
    expected: [true, false],
    inputs: [/unpkg\.com\/dequal@2\.0\.3\/dist\/index\.mjs$/u],
  },
  {
    id: "cjs",
    provider: "jsdelivr-raw",
    source: `
      import { destr } from "https://cdn.jsdelivr.net/npm/destr@2.0.5/dist/index.cjs";
      globalThis.smokeResult = destr('{"sample":42}');
    `,
    expected: { sample: 42 },
    inputs: [/cdn\.jsdelivr\.net\/npm\/destr@2\.0\.5\/dist\/index\.cjs$/u],
  },
  {
    id: "wasm-esbuild-map",
    ...sqlWasm,
    buildOptions: { loader: { ".wasm": "file" } },
    issue: "The plugin ignores esbuild's .wasm loader map and parses the CDN binary as JavaScript.",
  },
  {
    id: "wasm-plugin-loader",
    ...sqlWasm,
    pluginOptions: { defaultLoader: "file" },
  },
  {
    id: "esm-sh-transform",
    provider: "esm",
    source: `
      import escapeStringRegexp from "https://esm.sh/escape-string-regexp@5.0.0/index.js?bundle&target=es2022";
      globalThis.smokeResult = escapeStringRegexp("a.b");
    `,
    expected: "a\\.b",
    inputs: [/esm\.sh\/escape-string-regexp@5\.0\.0\/es2022\/escape-string-regexp\.bundle\.mjs$/u],
  },
];
