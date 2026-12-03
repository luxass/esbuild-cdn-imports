// Cases for esbuild's own features beside the plugin, where the answer depends on what a real
// CDN serves: stylesheets with fonts, files that esbuild emits, import attributes, the JSX
// runtime that esbuild imports, and esbuild's options for resolution and output.
// test/offline/esbuild-*.test.ts checks the same features with synthetic packages.

const woff2Header = "774f4632";

// KaTeX writes its fonts as url(fonts/KaTeX_AMS-Regular.woff2): a relative URL with no "./".
const katexStylesheet = {
  source: 'import "katex/dist/katex.min.css";',
  versions: { katex: "0.16.11" },
  buildOptions: { loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" } },
  assets: [
    { path: /(?:^|[/\\])KaTeX_AMS-Regular-[A-Z0-9]+\.woff2$/u, header: woff2Header },
    { path: /(?:^|[/\\])entry\.css$/u, text: /url\("?\.\/KaTeX_AMS-Regular-[A-Z0-9]+\.woff2/u },
  ],
  // The plugin must not read "fonts" as the name of a package.
  forbiddenRequests: [/\/fonts@/u],
};

// Font Awesome writes url(../webfonts/fa-brands-400.woff2), which starts with a dot.
const fontAwesomeStylesheet = {
  source: 'import "@fortawesome/fontawesome-free/css/all.min.css";',
  versions: { "@fortawesome/fontawesome-free": "6.7.2" },
  buildOptions: { loader: { ".woff2": "file", ".ttf": "file" } },
  assets: [
    // The name of an emitted file ends with its extension: no query of the module ID follows.
    { path: /(?:^|[/\\])fa-brands-400-[A-Z0-9]+\.woff2$/u, header: woff2Header },
    { path: /(?:^|[/\\])fa-solid-900-[A-Z0-9]+\.woff2$/u, header: woff2Header },
    { path: /(?:^|[/\\])entry\.css$/u, text: /url\("?\.\/fa-brands-400-[A-Z0-9]+\.woff2"?\)/u },
  ],
};

const normalizeStylesheet = {
  versions: { "normalize.css": "8.0.1" },
  assets: [{ path: /(?:^|[/\\])entry\.css$/u, text: /\bhtml\s*\{[^}]*\bline-height:\s*1\.15\b/u }],
};

const jsonAttribute = {
  source: `
    import manifest from "is-number/package.json" with { type: "json" };
    globalThis.smokeResult = [manifest.name, manifest.version];
  `,
  versions: { "is-number": "7.0.0" },
  expected: ["is-number", "7.0.0"],
};

const licenseText = {
  source: `
    import license from "ms/license.md";
    globalThis.smokeResult = [typeof license, license.includes("MIT License")];
  `,
  versions: { ms: "2.1.3" },
  buildOptions: { loader: { ".md": "text" } },
  expected: ["string", true],
};

const sqlWasmFile = {
  source: `
    import wasmUrl from "sql.js/dist/sql-wasm.wasm";
    globalThis.wasmAssetUrl = wasmUrl;
  `,
  versions: { "sql.js": "1.13.0" },
  buildOptions: { loader: { ".wasm": "file" } },
  assets: [
    { path: /(?:^|[/\\])sql-wasm-[A-Z0-9]+\.wasm$/u, header: "0061736d01000000" },
    { path: /(?:^|[/\\])entry\.js$/u, text: /"\.\/sql-wasm-[A-Z0-9]+\.wasm"/u },
  ],
};

// yocto-queue, which p-limit imports, has private class fields (ES2022).
const modernSyntax = {
  source: `
    import pLimit from "p-limit";
    const limit = pLimit(1);
    globalThis.smokeResult = Promise.all([limit(() => 1), limit(async () => 2)]);
  `,
  versions: { "p-limit": "6.2.0", "yocto-queue": "1.1.1" },
  buildOptions: { target: "es2015", minify: true },
  expected: [1, 2],
  // esbuild lowers private fields and async functions for ES2015, whatever the CDN served.
  assets: [{ path: /(?:^|[/\\])entry\.js$/u, text: /^(?![\s\S]*(?:#head|async ))[\s\S]+$/u }],
};

const dequalSource = `
  import { dequal } from "dequal";
  globalThis.smokeResult = [dequal([1, 2], [1, 2]), dequal([1, 2], [2, 1])];
`;
const dequal = { source: dequalSource, versions: { dequal: "2.0.3" }, expected: [true, false] };

// A map names a CDN module by its module ID, and names no path of this machine.
const sourceMapWithoutLocalPaths = (moduleId) =>
  new RegExp(
    `^(?![\\s\\S]*(?:/tmp/|/home/))[\\s\\S]*"sources":\\s*\\["cdn-imports:${moduleId}`,
    "u",
  );

const reactVersions = { react: "19.1.0", "react-dom": "19.1.0", scheduler: "0.26.0" };
// esbuild inserts the import of "react/jsx-runtime". A hook reads the dispatcher that the
// renderer sets on its own React, so the render fails when the bundle has two copies.
const reactJsxSource = `
  import { useState } from "react";
  import { renderToString } from "react-dom/server";
  function App() {
    const [count] = useState(42);
    return <b>{count}</b>;
  }
  globalThis.smokeResult = renderToString(<App />);
`;
const reactJsx = {
  source: reactJsxSource,
  versions: reactVersions,
  buildOptions: {
    stdin: { contents: reactJsxSource, loader: "jsx", sourcefile: "fixture.jsx" },
    jsx: "automatic",
  },
  expected: "<b>42</b>",
  forbiddenWarnings: [/^Two (?:versions|modes|builds) of one package/u],
};

const preactJsxSource = `
  import { render } from "preact-render-to-string";
  import { useState } from "preact/hooks";
  function App() {
    const [count] = useState(42);
    return <b>{count}</b>;
  }
  globalThis.smokeResult = render(<App />);
`;
const preactJsx = {
  source: preactJsxSource,
  versions: { preact: "10.26.9", "preact-render-to-string": "6.5.13" },
  buildOptions: {
    stdin: { contents: preactJsxSource, loader: "jsx", sourcefile: "fixture.jsx" },
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  expected: "<b>42</b>",
};

// preact/compat exports the React version that it stands in for.
const aliasReactToPreact = {
  source: `
    import { version } from "react";
    globalThis.smokeResult = version;
  `,
  versions: { react: "19.1.0", preact: "10.26.9" },
  buildOptions: { alias: { react: "preact/compat" } },
  expected: "18.3.1",
  inputs: [/\/preact@10\.26\.9\//u],
  forbiddenRequests: [/\/react@19\.1\.0/u],
};

// zustand has "sideEffects": false. Nothing uses the import, so esbuild can drop the package,
// and with it React, which zustand's entry imports.
const unusedSideEffectFreeImport = {
  source: `
    import { create } from "zustand";
    import { dequal } from "dequal";
    globalThis.smokeResult = dequal([1], [1]);
  `,
  versions: { zustand: "5.0.3", react: "19.1.0", dequal: "2.0.3" },
  expected: true,
  excludedInputs: [/\/zustand@/u, /\/react@/u],
};

const trailingSlash = {
  source: `
    import { dequal as plain } from "dequal";
    import { dequal as slash } from "dequal/";
    globalThis.smokeResult = plain === slash;
  `,
  versions: { dequal: "2.0.3" },
  expected: true,
};

const dynamicImport = {
  source: `
    globalThis.smokeResult = import("dequal").then(({ dequal }) => dequal([1, 2], [1, 2]));
  `,
  versions: { dequal: "2.0.3" },
  expected: true,
};

const clsx = {
  source: `
    import clsx from "clsx";
    globalThis.smokeResult = clsx("a", { b: true, c: false });
  `,
  versions: { clsx: "1.2.1" },
  expected: "a b",
};

// The host of the published files of each provider key, for a case that imports a file by URL.
const publishedFileHosts = {
  "unpkg-raw": "https://unpkg.com",
  "jsdelivr-raw": "https://cdn.jsdelivr.net/npm",
};

// Leaflet writes its images as url(images/layers.png): a relative URL with no "./".
const leafletStylesheet = {
  source: 'import "leaflet/dist/leaflet.css";',
  versions: { leaflet: "1.9.4" },
  buildOptions: { loader: { ".png": "file" } },
  assets: [
    { path: /(?:^|[/\\])layers-[A-Z0-9]+\.png$/u, header: "89504e470d0a1a0a" },
    { path: /(?:^|[/\\])marker-icon-[A-Z0-9]+\.png$/u, header: "89504e470d0a1a0a" },
    { path: /(?:^|[/\\])entry\.css$/u, text: /url\("?\.\/layers-[A-Z0-9]+\.png"?\)/u },
  ],
  // The plugin must not read "images" as the name of a package.
  forbiddenRequests: [/\/images@/u],
  // The stylesheet has "behavior: url(#default#VML)" for old Internet Explorer. A url() that
  // starts with "#" names no file, and it stays in the output as written.
  externalImports: ["#default#VML"],
};

const leafletMarker = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/images/marker-icon.png";
const absoluteUrlStylesheet = `
  @import "normalize.css/normalize.css";
  .marker { background: url(${leafletMarker}); }
  .marker-without-scheme { background: url(${leafletMarker.replace("https:", "")}); }
`;

/** Live cases for esbuild features: CSS, emitted files, import attributes, JSX, and build options. */
export const esbuildFeatureCases = [
  // CSS: a stylesheet of a package with fonts.
  {
    id: "esbuild-feature-css-fonts-no-dot-katex-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...katexStylesheet,
  },
  {
    id: "esbuild-feature-css-fonts-no-dot-katex-unpkg-raw",
    provider: "unpkg-raw",
    ...katexStylesheet,
  },
  { id: "esbuild-feature-css-fonts-no-dot-katex-esm", provider: "esm", ...katexStylesheet },
  {
    id: "esbuild-feature-css-fonts-fontawesome-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...fontAwesomeStylesheet,
  },
  {
    id: "esbuild-feature-css-fonts-fontawesome-unpkg-raw",
    provider: "unpkg-raw",
    ...fontAwesomeStylesheet,
  },
  { id: "esbuild-feature-css-fonts-fontawesome-esm", provider: "esm", ...fontAwesomeStylesheet },
  {
    id: "esbuild-feature-css-fonts-fontawesome-esm-published",
    provider: "esm-published",
    ...fontAwesomeStylesheet,
  },
  {
    // The dataurl loader puts each font into the stylesheet.
    id: "esbuild-feature-css-fonts-dataurl-fontawesome-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...fontAwesomeStylesheet,
    buildOptions: { loader: { ".woff2": "dataurl", ".ttf": "dataurl" } },
    assets: [{ path: /(?:^|[/\\])entry\.css$/u, text: /url\("?data:font\/woff2;base64,d09GMg/u }],
  },

  // CSS: the stylesheet itself, in each mode. jsDelivr builds JavaScript only.
  {
    id: "esbuild-feature-css-import-normalize-jsdelivr-esm",
    provider: "jsdelivr-esm",
    source: 'import "normalize.css/normalize.css";',
    ...normalizeStylesheet,
    inputs: [/cdn\.jsdelivr\.net\/npm\/normalize\.css@8\.0\.1\/normalize\.css$/u],
    forbiddenRequests: [/\/\+esm$/u],
  },
  {
    id: "esbuild-feature-css-import-normalize-esm-build",
    provider: "esm-build",
    source: 'import "normalize.css/normalize.css";',
    ...normalizeStylesheet,
  },
  {
    id: "esbuild-feature-css-import-normalize-unpkg-esm",
    provider: "unpkg-esm",
    source: 'import "normalize.css/normalize.css";',
    ...normalizeStylesheet,
  },
  {
    // The entry of the package is its stylesheet: "main": "normalize.css".
    id: "esbuild-feature-css-package-entry-normalize-unpkg-raw",
    provider: "unpkg-raw",
    source: 'import "normalize.css";',
    ...normalizeStylesheet,
    inputs: [/unpkg\.com\/normalize\.css@8\.0\.1\/normalize\.css$/u],
  },

  // Import attributes and loaders for a file of a package.
  { id: "esbuild-feature-json-attribute-esm", provider: "esm", ...jsonAttribute },
  {
    id: "esbuild-feature-json-attribute-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...jsonAttribute,
  },
  { id: "esbuild-feature-json-attribute-unpkg-raw", provider: "unpkg-raw", ...jsonAttribute },
  { id: "esbuild-feature-text-loader-esm", provider: "esm", ...licenseText },
  { id: "esbuild-feature-text-loader-jsdelivr-auto", provider: "jsdelivr-auto", ...licenseText },
  { id: "esbuild-feature-text-loader-unpkg-raw", provider: "unpkg-raw", ...licenseText },
  {
    id: "esbuild-feature-file-loader-wasm-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...sqlWasmFile,
  },
  { id: "esbuild-feature-file-loader-wasm-unpkg-raw", provider: "unpkg-raw", ...sqlWasmFile },
  {
    id: "esbuild-feature-file-loader-wasm-esm",
    provider: "esm",
    ...sqlWasmFile,
  },
  {
    id: "esbuild-feature-file-loader-wasm-esm-published",
    provider: "esm-published",
    ...sqlWasmFile,
  },

  // Output options.
  { id: "esbuild-feature-target-es2015-minify-esm", provider: "esm", ...modernSyntax },
  {
    id: "esbuild-feature-target-es2015-minify-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...modernSyntax,
  },
  { id: "esbuild-feature-target-es2015-minify-unpkg-raw", provider: "unpkg-raw", ...modernSyntax },
  {
    id: "esbuild-feature-global-name-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...dequal,
    buildOptions: { globalName: "FeatureBundle" },
    assets: [{ path: /(?:^|[/\\])entry\.js$/u, text: /^var FeatureBundle = /u }],
  },
  {
    id: "esbuild-feature-sourcemap-sources-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...dequal,
    buildOptions: { sourcemap: "linked" },
    assets: [
      {
        path: /(?:^|[/\\])entry\.js\.map$/u,
        text: sourceMapWithoutLocalPaths(
          'https://cdn\\.jsdelivr\\.net/npm/dequal@2\\.0\\.3/dist/index\\.mjs"',
        ),
      },
    ],
  },
  {
    id: "esbuild-feature-sourcemap-sources-esm",
    provider: "esm",
    ...dequal,
    buildOptions: { sourcemap: "linked" },
    assets: [
      {
        path: /(?:^|[/\\])entry\.js\.map$/u,
        text: sourceMapWithoutLocalPaths('https://esm\\.sh/dequal@2\\.0\\.3/es2022/dequal\\.mjs"'),
      },
    ],
  },
  {
    // React's published files have a "@license React" comment in each file.
    id: "esbuild-feature-legal-comments-linked-react-jsdelivr-raw",
    provider: "jsdelivr-raw",
    source: `
      import { version } from "react";
      globalThis.smokeResult = version;
    `,
    versions: { react: "19.1.0" },
    buildOptions: { legalComments: "linked" },
    expected: "19.1.0",
    assets: [
      { path: /(?:^|[/\\])entry\.js\.LEGAL\.txt$/u, text: /@license React/u },
      { path: /(?:^|[/\\])entry\.js$/u, text: /^(?![\s\S]*@license React)[\s\S]+$/u },
    ],
  },
  {
    id: "esbuild-feature-keep-names-minify-unpkg-raw",
    provider: "unpkg-raw",
    source: `
      import Queue from "yocto-queue";
      globalThis.smokeResult = Queue.name;
    `,
    versions: { "yocto-queue": "1.1.1" },
    buildOptions: { minify: true, keepNames: true },
    expected: "Queue",
  },
  {
    id: "esbuild-feature-side-effects-false-zustand-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...unusedSideEffectFreeImport,
  },
  {
    id: "esbuild-feature-side-effects-false-zustand-unpkg-raw",
    provider: "unpkg-raw",
    ...unusedSideEffectFreeImport,
  },

  // The JSX runtime that esbuild imports for jsx: "automatic".
  { id: "esbuild-feature-jsx-automatic-react-esm", provider: "esm", ...reactJsx },
  {
    id: "esbuild-feature-jsx-automatic-react-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...reactJsx,
  },
  { id: "esbuild-feature-jsx-automatic-react-jsdelivr-raw", provider: "jsdelivr-raw", ...reactJsx },
  { id: "esbuild-feature-jsx-automatic-react-unpkg-raw", provider: "unpkg-raw", ...reactJsx },
  { id: "esbuild-feature-jsx-automatic-react-unpkg-esm", provider: "unpkg-esm", ...reactJsx },
  { id: "esbuild-feature-jsx-import-source-preact-esm", provider: "esm", ...preactJsx },
  {
    id: "esbuild-feature-jsx-import-source-preact-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...preactJsx,
  },
  { id: "esbuild-feature-jsx-import-source-preact-unpkg-raw", provider: "unpkg-raw", ...preactJsx },

  // Resolution options.
  { id: "esbuild-feature-alias-react-preact-compat-esm", provider: "esm", ...aliasReactToPreact },
  {
    id: "esbuild-feature-alias-react-preact-compat-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...aliasReactToPreact,
  },
  {
    // `external` applies to a bare import in a published file.
    id: "esbuild-feature-external-react-in-published-zustand-jsdelivr-raw",
    provider: "jsdelivr-raw",
    source: 'export { create } from "zustand";',
    versions: { zustand: "5.0.3", react: "19.1.0" },
    buildOptions: { format: "esm", external: ["react"] },
    externalImports: ["react"],
    inputs: [/\/zustand@5\.0\.3\//u],
    forbiddenRequests: [/\/react@/u],
  },
  {
    // README, "build": a CDN build names React by URL, and `external` alone does not match a
    // URL. `build.external` asks the CDN for a bare import, which `external` then keeps.
    id: "esbuild-feature-external-react-in-built-zustand-esm",
    provider: "esm",
    source: 'export { create } from "zustand";',
    versions: { zustand: "5.0.3", react: "19.1.0" },
    pluginOptions: { build: { external: ["react"] } },
    buildOptions: { format: "esm", external: ["react"] },
    externalImports: ["react"],
    inputs: [/\/zustand@5\.0\.3\//u],
  },
  {
    // The development file of React is in the bundle when `define` says so.
    id: "esbuild-feature-define-node-env-development-jsdelivr-raw",
    provider: "jsdelivr-raw",
    source: `
      import { version } from "react";
      globalThis.smokeResult = version;
    `,
    versions: { react: "19.1.0" },
    buildOptions: { define: { "process.env.NODE_ENV": '"development"' } },
    expected: "19.1.0",
    inputs: [/\/react@19\.1\.0\/cjs\/react\.development\.js$/u],
    excludedInputs: [/\/react\.production\.js$/u],
    forbiddenRequests: [/\/react\.production\.js$/u],
  },
  {
    // With `packages: "external"` the plugin leaves each package import to esbuild, which keeps
    // it in the output. A URL is no package import, so its module is still in the bundle.
    id: "esbuild-feature-packages-external-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: `
      export { dequal } from "https://cdn.jsdelivr.net/npm/dequal@2.0.3/dist/index.mjs";
      export { default as isNumber } from "is-number";
      export { h } from "preact@10.26.9";
    `,
    buildOptions: { format: "esm", packages: "external" },
    externalImports: ["is-number", "preact@10.26.9"],
    inputs: [/cdn\.jsdelivr\.net\/npm\/dequal@2\.0\.3\/dist\/index\.mjs$/u],
    forbiddenRequests: [/is-number/u, /preact/u],
  },
  {
    // An entry of `external` names a package without a version. It also matches an import
    // with one, and the import stays as written.
    id: "esbuild-feature-external-matches-import-with-version-jsdelivr-raw",
    provider: "jsdelivr-raw",
    source: `
      export { create } from "zustand";
      export { version } from "react@19.1.0";
      export { jsx } from "react@19.1.0/jsx-runtime";
    `,
    versions: { zustand: "5.0.3" },
    buildOptions: { format: "esm", external: ["react"] },
    externalImports: ["react", "react@19.1.0", "react@19.1.0/jsx-runtime"],
    inputs: [/\/zustand@5\.0\.3\//u],
    forbiddenRequests: [/\/react@/u],
  },
  {
    id: "esbuild-feature-main-fields-default-clsx-unpkg-raw",
    provider: "unpkg-raw",
    ...clsx,
    inputs: [/unpkg\.com\/clsx@1\.2\.1\/dist\/clsx\.m\.js$/u],
  },
  {
    id: "esbuild-feature-main-fields-main-clsx-unpkg-raw",
    provider: "unpkg-raw",
    ...clsx,
    buildOptions: { mainFields: ["main"] },
    inputs: [/unpkg\.com\/clsx@1\.2\.1\/dist\/clsx\.js$/u],
  },

  // Imports that are not plain package names.
  {
    id: "esbuild-feature-data-url-beside-package-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: `
      import base from "data:text/javascript,export default 41";
      import { dequal } from "dequal";
      globalThis.smokeResult = [base + 1, dequal([1], [1])];
    `,
    versions: { dequal: "2.0.3" },
    expected: [42, true],
  },
  {
    id: "esbuild-feature-trailing-slash-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...trailingSlash,
    uniqueInputs: [/\/dequal@2\.0\.3\//u],
  },
  {
    id: "esbuild-feature-trailing-slash-unpkg-raw",
    provider: "unpkg-raw",
    ...trailingSlash,
    uniqueInputs: [/\/dequal@2\.0\.3\//u],
  },
  {
    id: "esbuild-feature-trailing-slash-esm",
    provider: "esm",
    ...trailingSlash,
    forbiddenRequests: [/\/dequal@2\.0\.3\/\?/u],
  },
  {
    id: "esbuild-feature-trailing-slash-unpkg-esm",
    provider: "unpkg-esm",
    ...trailingSlash,
    forbiddenRequests: [/\/dequal@2\.0\.3\/(?:\?|$)/u],
  },
  { id: "esbuild-feature-dynamic-import-esm", provider: "esm", ...dynamicImport },
  {
    id: "esbuild-feature-dynamic-import-jsdelivr-auto",
    provider: "jsdelivr-auto",
    ...dynamicImport,
  },
  { id: "esbuild-feature-dynamic-import-unpkg-raw", provider: "unpkg-raw", ...dynamicImport },

  // TypeScript source of a package.
  ...["unpkg-raw", "jsdelivr-raw"].map((provider) => ({
    // focusManager.ts imports "./subscribable" and "./utils", which are .ts files. For an
    // import in a TypeScript module the plugin tries .ts first. The import is a URL, because
    // the exports of the package do not name its source files.
    id: `esbuild-feature-typescript-extensionless-import-${provider}`,
    provider,
    source: `
      import { focusManager } from "${publishedFileHosts[provider]}/@tanstack/query-core@5.66.0/src/focusManager.ts";
      const seen = [];
      const unsubscribe = focusManager.subscribe((focused) => seen.push(focused));
      focusManager.setFocused(false);
      unsubscribe();
      globalThis.smokeResult = [focusManager.isFocused(), seen];
    `,
    expected: [false, [false]],
    inputs: [
      /\/query-core@5\.66\.0\/src\/focusManager\.ts$/u,
      /\/query-core@5\.66\.0\/src\/subscribable\.ts$/u,
      /\/query-core@5\.66\.0\/src\/utils\.ts$/u,
    ],
    // .ts is the first candidate, so no JavaScript candidate is requested.
    forbiddenRequests: [/\/src\/(?:subscribable|utils)\.(?:js|mjs|json)$/u],
  })),
  ...["unpkg-raw", "jsdelivr-raw"].map((provider) => ({
    // The TypeScript source of @noble/hashes imports "./_md.js" and "./utils.js", which are
    // the files _md.ts and utils.ts. The plugin requests the .js file, which does not exist
    // in src/, and then the .ts file, as esbuild does for a file on disk.
    id: `esbuild-feature-typescript-js-import-of-ts-file-${provider}`,
    provider,
    source: `
      import { sha256 } from "${publishedFileHosts[provider]}/@noble/hashes@1.7.1/src/sha256.ts";
      import { bytesToHex } from "${publishedFileHosts[provider]}/@noble/hashes@1.7.1/src/utils.ts";
      globalThis.smokeResult = bytesToHex(sha256(new Uint8Array([97, 98, 99])));
    `,
    versions: { "@noble/hashes": "1.7.1" },
    expected: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    inputs: [/\/hashes@1\.7\.1\/src\/sha256\.ts$/u, /\/hashes@1\.7\.1\/src\/_md\.ts$/u],
    requiredRequests: [/\/hashes@1\.7\.1\/src\/_md\.js$/u],
  })),

  // A url() token with an absolute URL, a file with no loader, and a runtime scheme.
  {
    // The stylesheet is the user's own. Its url() names a file on a host, which stays in
    // the output as written, as in esbuild alone. The @import of a package is bundled.
    id: "esbuild-feature-css-url-token-absolute-url-jsdelivr-raw",
    provider: "jsdelivr-raw",
    source: absoluteUrlStylesheet,
    versions: { "normalize.css": "8.0.1" },
    buildOptions: {
      stdin: { contents: absoluteUrlStylesheet, loader: "css", sourcefile: "fixture.css" },
      loader: { ".png": "file" },
    },
    externalImports: [leafletMarker, leafletMarker.replace("https:", "")],
    inputs: [/cdn\.jsdelivr\.net\/npm\/normalize\.css@8\.0\.1\/normalize\.css$/u],
    forbiddenRequests: [/marker-icon\.png/u],
    assets: [
      {
        path: /(?:^|[/\\])entry\.js$/u,
        text: /url\(https:\/\/cdn\.jsdelivr\.net\/npm\/leaflet@1\.9\.4\/dist\/images\/marker-icon\.png\)[\s\S]*url\(\/\/cdn\.jsdelivr\.net\//u,
      },
    ],
  },
  {
    id: "esbuild-feature-css-images-no-dot-leaflet-jsdelivr-raw",
    provider: "jsdelivr-raw",
    ...leafletStylesheet,
  },
  {
    id: "esbuild-feature-css-images-no-dot-leaflet-unpkg-raw",
    provider: "unpkg-raw",
    ...leafletStylesheet,
  },
  { id: "esbuild-feature-css-images-no-dot-leaflet-esm", provider: "esm", ...leafletStylesheet },
  {
    // esbuild has no loader for a .png file. The error names the URL and the option to set.
    id: "esbuild-feature-no-loader-png-unpkg-raw",
    provider: "unpkg-raw",
    source:
      'import marker from "leaflet/dist/images/marker-icon.png"; globalThis.smokeResult = marker;',
    versions: { leaflet: "1.9.4" },
    deny: /^No loader is configured for "\.png" files: https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/images\/marker-icon\.png\. Set a loader for the extension in esbuild's "loader" option/u,
  },
  {
    id: "esbuild-feature-no-loader-png-esm",
    provider: "esm",
    source:
      'import marker from "leaflet/dist/images/marker-icon.png"; globalThis.smokeResult = marker;',
    versions: { leaflet: "1.9.4" },
    deny: /^No loader is configured for "\.png" files: https:\/\/esm\.sh\/leaflet@1\.9\.4\/dist\/images\/marker-icon\.png\?target=es2022\. /u,
  },
  {
    // An import with a scheme that only a runtime knows stays external, with a warning.
    id: "esbuild-feature-runtime-scheme-in-user-file-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: `
      import "cloudflare:email";
      export { dequal } from "dequal";
    `,
    versions: { dequal: "2.0.3" },
    buildOptions: { format: "esm" },
    externalImports: ["cloudflare:email"],
    requiredWarnings: [/^"cloudflare:email" is provided by the runtime, not by npm/u],
  },
];
