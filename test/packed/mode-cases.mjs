// Cases for the `mode`, `build`, and `packages` options: published files on esm.sh, auto mode
// on jsDelivr and esm.sh, require() in a browser build, the build target and conditions that
// esm.sh gets from esbuild's options, and one package with its own mode.
// node-library-cases.mjs runs the Node libraries on esm.sh's published files, a package with a
// directory `main` among them.

const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };

// Only React's Node renderer has renderToPipeableStream, so the probe tells which one was built.
const reactServerSource = `
  import React from "react";
  import * as renderer from "react-dom/server";
  globalThis.smokeResult = {
    html: renderer.renderToString(React.createElement("b", null, "probe")),
    pipeable: typeof renderer.renderToPipeableStream,
  };
`;
const reactNodeResult = { html: "<b>probe</b>", pipeable: "function" };

// React hooks read a dispatcher that the renderer sets on its own React copy, so this render
// fails when the app and the renderer load two copies.
const reactHooksSource = `
  import { createElement, useMemo, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = renderToString(createElement(App, { increment: 3 }));
`;
const reactHooksResult = '<output data-total="7">total</output>';

// Hooks read the component that their own Preact core is rendering; a second core leaves it unset.
const preactHooksSource = `
  import { h, render } from "preact";
  import { useMemo, useState } from "preact/hooks";
  // The test component renders no DOM, but Preact expects a document global.
  globalThis.document = {};
  const container = { childNodes: [], firstChild: null };
  const observed = [];
  function App({ increment }) {
    const [count] = useState(4);
    observed.push(useMemo(() => count + increment, [increment]));
    return null;
  }
  render(h(App, { increment: 3 }), container);
  render(h(App, { increment: 5 }), container);
  globalThis.smokeResult = observed.join(",");
`;

// A request to jsDelivr for a build, and a request to esm.sh that is neither a published file
// nor a package.json.
const jsdelivrBuildRequest = /\/\+esm$/u;
const esmShBuildRequest = /^https:\/\/esm\.sh\/(?!.*(?:[?&]raw=true|\/package\.json)$)/u;

/** Matches a published file that esm.sh serves with its `?raw` mark. */
function esmShPublishedFile(path) {
  return new RegExp(`/${path.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\?raw=true$`, "u");
}

const esmPublishedCases = [
  // A CommonJS graph: the `browser` field names the entry, which requires "./common" without
  // an extension and the package ms.
  {
    id: "esm-published-debug-browser",
    provider: "esm-published",
    source: `
      import debug from "debug";
      globalThis.smokeResult = {
        namespace: debug("probe:dummy").namespace,
        hasBrowserFormatter: typeof debug.formatters.j === "function",
      };
    `,
    versions: { debug: "4.4.0", ms: "2.1.3" },
    expected: { namespace: "probe:dummy", hasBrowserFormatter: true },
    inputs: [
      esmShPublishedFile("debug@4.4.0/src/browser.js"),
      esmShPublishedFile("debug@4.4.0/src/common.js"),
      esmShPublishedFile("ms@2.1.3/index.js"),
    ],
    excludedInputs: [/\/debug@4\.4\.0\/src\/node\.js/u],
    forbiddenRequests: [esmShBuildRequest],
  },
  // A browser map: object-inspect maps "./util.inspect.js" to false for browsers.
  {
    id: "esm-published-inspect-browser",
    provider: "esm-published",
    source: `
      import inspect from "object-inspect";
      const value = Object.defineProperty({ ok: true }, Symbol.for("nodejs.util.inspect.custom"), {
        value: () => "node-custom",
      });
      globalThis.smokeResult = inspect(value);
    `,
    versions: { "object-inspect": "1.13.4" },
    expected: "{ ok: true }",
    inputs: [esmShPublishedFile("object-inspect@1.13.4/index.js")],
    excludedInputs: [/\/object-inspect@1\.13\.4\/util\.inspect/u],
    forbiddenRequests: [esmShBuildRequest],
    externalImports: [],
  },
  // The same package in a Node build loads the file that the browser map removes.
  {
    id: "esm-published-inspect-node",
    provider: "esm-published",
    platform: "node",
    format: "cjs",
    source: `
      import inspect from "object-inspect";
      const value = Object.defineProperty({ ok: true }, Symbol.for("nodejs.util.inspect.custom"), {
        value: () => "node-custom",
      });
      globalThis.smokeResult = inspect(value);
    `,
    versions: { "object-inspect": "1.13.4" },
    expected: "node-custom",
    inputs: [
      esmShPublishedFile("object-inspect@1.13.4/index.js"),
      esmShPublishedFile("object-inspect@1.13.4/util.inspect.js"),
    ],
    forbiddenRequests: [esmShBuildRequest],
    externalImports: ["util"],
  },
  // An `exports` map with ES modules: the hooks file imports the bare name "preact", which
  // must be the app's own core.
  {
    id: "esm-published-identity-preact",
    provider: "esm-published",
    source: preactHooksSource,
    versions: { preact: "10.26.9" },
    expected: "7,9",
    uniqueInputs: [
      esmShPublishedFile("preact@10.26.9/dist/preact.module.js"),
      /\/preact@[^/]+\/dist\/preact\./u,
    ],
    forbiddenRequests: [esmShBuildRequest],
  },
];

const jsdelivrAutoCases = [
  // "/+esm" is a browser build. For a Node build, auto mode must select published files, and
  // only those give React's Node renderer.
  {
    id: "jsdelivr-auto-react-node",
    provider: "jsdelivr-auto",
    platform: "node",
    // React's Node renderer calls require() for Node builtins.
    format: "cjs",
    source: reactServerSource,
    versions: reactVersions,
    expected: reactNodeResult,
    inputs: [/\/react-dom@19\.1\.0\/server\.node\.js$/u],
    uniqueInputs: [
      /\/react@19\.1\.0\/cjs\/react\.production\.js$/u,
      /\/react@[^/]+\/cjs\/react\./u,
    ],
    forbiddenRequests: [jsdelivrBuildRequest],
    externalImports: ["util", "crypto", "async_hooks", "stream"],
  },
  // For a browser build without conditions, auto mode must use the build.
  {
    id: "jsdelivr-auto-react-browser",
    provider: "jsdelivr-auto",
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\/\+esm$/u],
    uniqueInputs: [/\/react@19\.1\.0\/\+esm$/u, /\/react@[^/]+\/(?:\+esm|index\.js)$/u],
    forbiddenRequests: [/\/package\.json$/u],
  },
  // "/+esm" accepts no conditions, so esbuild's conditions select published files, and the
  // `workerd` condition then selects React's edge renderer.
  {
    id: "jsdelivr-auto-react-workerd-condition",
    provider: "jsdelivr-auto",
    source: reactServerSource,
    versions: reactVersions,
    buildOptions: { conditions: ["workerd"] },
    inputs: [/\/react-dom@19\.1\.0\/server\.edge\.js$/u],
    excludedInputs: [/\/react-dom@19\.1\.0\/server\.(?:browser|node)\.js$/u],
    forbiddenRequests: [jsdelivrBuildRequest],
  },
];

const esmAutoCases = [
  // A CDN build is made for browsers. For a Node build, auto mode must select published files
  // on esm.sh too, and only React's Node renderer has renderToPipeableStream.
  {
    id: "esm-auto-react-node",
    provider: "esm",
    platform: "node",
    // React's Node renderer calls require() for Node builtins.
    format: "cjs",
    source: reactServerSource,
    versions: reactVersions,
    expected: reactNodeResult,
    inputs: [/\/react-dom@19\.1\.0\/server\.node\.js\?raw=true$/u],
    uniqueInputs: [
      /\/react@19\.1\.0\/cjs\/react\.production\.js\?raw=true$/u,
      /\/react@[^/]+\/(?:cjs|[\w-]+)\/react\./u,
    ],
    forbiddenRequests: [esmShBuildRequest],
    externalImports: ["util", "crypto", "async_hooks", "stream"],
  },
];

// A build is an ES module, so require() of it gives a namespace object with the CommonJS value
// under `default`, and `minimist(…)` fails with "minimist is not a function". The app's own file
// requires the package, which makes it a shared package. So the require() gets a CommonJS view
// of the build that an import gets, and the view hands on the function. No published file is
// requested. shared-require-cases.mjs has a require() of a package that is not shared, which
// loads published files.
const requireMinimistSource = `
  const minimist = require("minimist");
  globalThis.smokeResult = [typeof minimist, minimist(["--port", "80", "-v"])];
`;
const requireMinimistResult = ["function", { _: [], port: 80, v: true }];
const publishedMinimistRequest = /\/minimist@[^/]+\/(?:package\.json|index\.js)/u;

const requireCases = [
  {
    id: "esm-require-minimist-browser",
    provider: "esm",
    source: requireMinimistSource,
    versions: { minimist: "1.2.8" },
    expected: requireMinimistResult,
    uniqueInputs: [/\/minimist@1\.2\.8\/es2022\/minimist\.mjs$/u],
    forbiddenRequests: [publishedMinimistRequest],
  },
  {
    id: "jsdelivr-auto-require-minimist-browser",
    provider: "jsdelivr-auto",
    source: requireMinimistSource,
    versions: { minimist: "1.2.8" },
    expected: requireMinimistResult,
    uniqueInputs: [/\/minimist@1\.2\.8\/\+esm$/u, /\/minimist@/u],
    forbiddenRequests: [publishedMinimistRequest],
  },
  // A requested build gives the same module.
  {
    id: "esm-build-require-minimist-browser",
    provider: "esm-build",
    source: requireMinimistSource,
    versions: { minimist: "1.2.8" },
    expected: requireMinimistResult,
    uniqueInputs: [/\/minimist@1\.2\.8\/es2022\/minimist\.mjs$/u],
    forbiddenRequests: [publishedMinimistRequest],
  },
  // `mode: "published"` for the package is unchanged: every request gets published files.
  {
    id: "esm-require-minimist-browser-published",
    provider: "esm",
    pluginOptions: { packages: { minimist: { mode: "published" } } },
    source: requireMinimistSource,
    versions: { minimist: "1.2.8" },
    expected: requireMinimistResult,
    inputs: [/\/minimist@1\.2\.8\/index\.js\?raw=true$/u],
    forbiddenRequests: [esmShBuildRequest],
  },
  {
    id: "jsdelivr-auto-require-minimist-browser-published",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { minimist: { mode: "published" } } },
    source: requireMinimistSource,
    versions: { minimist: "1.2.8" },
    expected: requireMinimistResult,
    inputs: [/\/minimist@1\.2\.8\/index\.js$/u],
    forbiddenRequests: [jsdelivrBuildRequest],
  },
];

const esmTargetCases = [
  // `mode: "cdn-build"` still requests esm.sh's build for a Node build, and esbuild's Node
  // platform must reach esm.sh as ?target=node. Without it esm.sh builds the browser renderer,
  // which has no renderToPipeableStream.
  {
    id: "esm-build-react-node-target",
    provider: "esm-build",
    platform: "node",
    format: "esm",
    source: reactServerSource,
    versions: reactVersions,
    expected: reactNodeResult,
    requiredRequests: [
      /^https:\/\/esm\.sh\/react@19\.1\.0\?target=node$/u,
      /^https:\/\/esm\.sh\/react-dom@19\.1\.0\/server\?target=node$/u,
    ],
    forbiddenRequests: [/[?&]target=(?!node)/u, /\/es2022\//u, /[?&]raw=/u],
    uniqueInputs: [/\/react@19\.1\.0\/node\/react\.mjs$/u, /\/react@[^/]+\/[\w-]+\/react\.mjs$/u],
  },
  // A browser build names the default target, so that the answer does not depend on the
  // User-Agent header of the runtime that runs esbuild.
  {
    id: "esm-react-browser-target",
    provider: "esm",
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    requiredRequests: [
      /^https:\/\/esm\.sh\/react@19\.1\.0\?target=es2022$/u,
      /^https:\/\/esm\.sh\/react-dom@19\.1\.0\/server\?target=es2022$/u,
    ],
    forbiddenRequests: [/^https:\/\/esm\.sh\/[^?]*@[^/?]+(?:\/(?!es2022\/)[^?]*)?$/u],
    uniqueInputs: [/\/react@19\.1\.0\/es2022\/react\.mjs$/u, /\/react@[^/]+\/[\w-]+\/react\.mjs$/u],
  },
  // esbuild's conditions must reach esm.sh. React's `react-server` build has no useState.
  {
    id: "esm-react-server-condition",
    provider: "esm",
    source: `
      import * as React from "react";
      globalThis.smokeResult = { useState: typeof React.useState, cache: typeof React.cache };
    `,
    versions: { react: "19.1.0" },
    buildOptions: { conditions: ["react-server"] },
    expected: { useState: "undefined", cache: "function" },
    requiredRequests: [
      /^https:\/\/esm\.sh\/react@19\.1\.0\?target=es2022&conditions=react-server$/u,
    ],
  },
  // `build.conditions` wins over esbuild's conditions.
  {
    id: "esm-react-build-conditions-override",
    provider: "esm",
    source: `
      import * as React from "react";
      globalThis.smokeResult = { useState: typeof React.useState, cache: typeof React.cache };
    `,
    versions: { react: "19.1.0" },
    buildOptions: { conditions: ["react-server"] },
    pluginOptions: { build: { conditions: [] } },
    expected: { useState: "function", cache: "function" },
    requiredRequests: [/^https:\/\/esm\.sh\/react@19\.1\.0\?target=es2022$/u],
    forbiddenRequests: [/[?&]conditions=/u],
  },
];

// Limits of esm.sh's builds for Node, which `mode: "cdn-build"` still requests. Auto mode avoids
// both: node-library-cases.mjs runs the same imports on published files.
const esmNodeBuildLimitCases = [
  // An import of https://esm.sh/vue@3.5.13?target=node fails the same way: that build has no export.
  {
    id: "esm-build-vue-named-import-node",
    provider: "esm-build",
    platform: "node",
    format: "esm",
    source: `
      import { ref } from "vue";
      const count = ref(1);
      count.value += 2;
      globalThis.smokeResult = count.value;
    `,
    versions: { vue: "3.5.13" },
    expected: 3,
    providerLimitation:
      /^No matching export in "cdn-imports:https:\/\/esm\.sh\/vue@3\.5\.13\?target=node" for import "ref"$/u,
  },
  // An import of https://esm.sh/spdx-license-ids@3.0.20?target=node answers 404 too: the
  // package's entry is index.json, and esm.sh builds no module for it, for any target.
  {
    id: "esm-build-json-entry-node",
    provider: "esm-build",
    platform: "node",
    format: "esm",
    source: `
      import ids from "spdx-license-ids";
      globalThis.smokeResult = [ids.includes("MIT"), ids.includes("GPL-2.0")];
    `,
    versions: { "spdx-license-ids": "3.0.20" },
    expected: [true, false],
    providerLimitation:
      /failed to load https:\/\/esm\.sh\/spdx-license-ids@3\.0\.20\?target=node: 404/u,
  },
];

// Matches React's entry in either form: jsDelivr's build or the published file.
const reactEntry = /\/react@[^/]+\/(?:\+esm|index\.js)$/u;

// esm.unpkg.com gets the target from esbuild's Node platform too. Its cached hooks build names
// the core without a query. The plugin requests the core by its own plan, with the target, so
// the app and the hooks build share one core.
const unpkgEsmTargetCases = [
  {
    id: "unpkg-esm-derived-node-target",
    provider: "unpkg-esm",
    platform: "node",
    format: "cjs",
    source: preactHooksSource,
    versions: { preact: "10.26.9" },
    expected: "7,9",
    requiredRequests: [
      /^https:\/\/esm\.unpkg\.com\/preact@10\.26\.9\?target=node$/u,
      /^https:\/\/esm\.unpkg\.com\/preact@10\.26\.9\/hooks\?target=node$/u,
    ],
    uniqueInputs: [/(?<!\/@[\w.-]+)\/preact@[^/?]+(?:\?.*)?$/u],
  },
];

// The plugin's report of one package that is in the bundle as a CDN build and as published files.
const twoModesReport = /^Two modes of one package are in the bundle/u;

const packageOverrideCases = [
  // One package gets its own mode. jsDelivr's build of the renderer names React by URL
  // (/npm/react@19.1.0/+esm). The plugin must request that URL by React's own plan, so the
  // renderer and the app share React's published files, or the hooks find no dispatcher.
  {
    id: "jsdelivr-auto-override-react-published",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { react: { mode: "published" } } },
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\/\+esm$/u],
    uniqueInputs: [/\/react@19\.1\.0\/index\.js$/u, reactEntry],
    forbiddenRequests: [/\/react@[^/]+\/\+esm$/u],
    forbiddenWarnings: [twoModesReport],
  },
  // The override the other way round. The renderer's published files are CommonJS and call
  // require("react"). jsDelivr builds no module for require(). The renderer declares React as a
  // peer dependency, so React is a shared package, and the require() gets a CommonJS view of the
  // build that the app's `import` gets. Before the view, this case recorded two copies of React
  // and a hook that failed.
  {
    id: "jsdelivr-auto-override-react-dom-published",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { "react-dom": { mode: "published" } } },
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\.browser\.js$/u],
    excludedInputs: [/\/react-dom@[^/]+\/(?:.*\/)?\+esm$/u],
    uniqueInputs: [/\/react@19\.1\.0\/\+esm$/u, reactEntry],
    forbiddenRequests: [/\/react@[^/]+\/(?:package\.json|index\.js|cjs\/)/u],
    forbiddenWarnings: [twoModesReport],
  },
  // With the same mode for both packages the bundle has one React too, as published files.
  {
    id: "jsdelivr-auto-override-react-and-react-dom-published",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { "react*": { mode: "published" } } },
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\.browser\.js$/u],
    uniqueInputs: [/\/react@19\.1\.0\/index\.js$/u, reactEntry],
    forbiddenRequests: [jsdelivrBuildRequest],
    forbiddenWarnings: [twoModesReport],
  },
];

/** Covers the options that version 3 added: `mode` and its auto rules, `build` defaults, and `packages`. */
export const modeCases = [
  ...esmPublishedCases,
  ...jsdelivrAutoCases,
  ...esmAutoCases,
  ...requireCases,
  ...esmTargetCases,
  ...esmNodeBuildLimitCases,
  ...unpkgEsmTargetCases,
  ...packageOverrideCases,
];
