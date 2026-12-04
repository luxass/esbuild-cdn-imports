// Cases for one package whose `packages` entry differs from the entry of the package that
// imports it. The question behind them: a browser bundle in which `react-dom/server` must be
// the Node renderer, which has `renderToPipeableStream`.
//
// A CDN build names its dependencies itself, with its own build settings. esm.sh's Node build
// of `react-dom` names /react@19.1.0/node/react.mjs, while the app's own React is the build for
// es2022. That is one version and one mode, and two copies. The plugin reports the two builds
// and names the `packages` entry that gives React the same settings. The case beside it uses
// that entry.
//
// A different `mode` does not split React. The published files of `react-dom` call
// require("react"). React is a shared package, so that require() gets a CommonJS view of the CDN
// build that the app's `import` gets, and the bundle has one React. Before the view, this case
// recorded two copies of React and the report of two modes.

// A hook reads the dispatcher that the renderer sets on its own React copy, so the render fails
// with two copies of React. Only React's Node renderer has renderToPipeableStream.
const source = `
  import { createElement, useState } from "react";
  import * as renderer from "react-dom/server";
  function App() {
    const [count] = useState(42);
    return createElement("b", null, count);
  }
  globalThis.smokeResult = {
    html: renderer.renderToString(createElement(App)),
    pipeable: typeof renderer.renderToPipeableStream,
  };
`;
const versions = { react: "19.1.0", "react-dom": "19.1.0", scheduler: "0.26.0" };
const twoReacts = /Cannot read properties of null \(reading 'useState'\)/u;

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
  /^Two builds of one package are in the bundle/u,
];

// esbuild builds these bundles for the browser, and the Node renderer in them imports Node
// builtins. So the runner runs them under Node, as CommonJS, with the builtins external.
const nodeRendererInBrowserBundle = { format: "cjs", runtime: "node" };
const nodeTarget = { build: { target: "node" } };

// A build file of React on esm.sh, for any target.
const reactBuildFile = /(?<!\/@[\w.-]+)\/react@[^/]+\/(?:[\w-]+\/)+react\.mjs$/u;

const esmShTargetCases = [
  // Only the renderer has the Node target. Its build names React's Node build by path.
  {
    id: "build-settings-react-dom-node-target-esm",
    provider: "esm",
    ...nodeRendererInBrowserBundle,
    pluginOptions: { packages: { "react-dom": nodeTarget } },
    source,
    versions,
    expected: { html: "<b>42</b>", pipeable: "function" },
    inputs: [/\/react@19\.1\.0\/es2022\/react\.mjs$/u, /\/react@19\.1\.0\/node\/react\.mjs$/u],
    requiredWarnings: [
      /^Two builds of one package are in the bundle: react@19\.1\.0 built for es2022, which fixture\.js imports, and built for node, which react-dom@19\.1\.0 imports\..* To request one build everywhere, set packages: \{ "react": \{ build: \{ target: "node" \} \} \} in the plugin options\./u,
    ],
    pluginLimitation: twoReacts,
  },
  // The entry from the report: React has the same settings as the renderer.
  {
    id: "build-settings-react-dom-node-target-esm-entry-from-report-control",
    provider: "esm",
    ...nodeRendererInBrowserBundle,
    pluginOptions: { packages: { "react-dom": nodeTarget, react: nodeTarget } },
    source,
    versions,
    expected: { html: "<b>42</b>", pipeable: "function" },
    inputs: [/\/react@19\.1\.0\/node\/react\.mjs$/u, /\/react-dom@19\.1\.0\/node\/server\.mjs$/u],
    uniqueInputs: [reactBuildFile],
    forbiddenWarnings: duplicateReports,
  },
];

// Matches React's entry in either form: jsDelivr's build or the published file.
const reactEntry = /\/react@[^/]+\/(?:\+esm|index\.js)$/u;

// The same question with `mode` on jsDelivr. A browser build selects the browser renderer from
// the published files, which has no renderToPipeableStream, so these bundles run in the browser
// VM. One entry is enough: only the renderer has the mode, and React stays a CDN build.
const jsdelivrModeCases = [
  {
    id: "build-settings-react-dom-published-jsdelivr-auto",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { "react-dom": { mode: "published" } } },
    source,
    versions,
    expected: { html: "<b>42</b>", pipeable: "undefined" },
    inputs: [/\/react-dom@19\.1\.0\/server\.browser\.js$/u],
    uniqueInputs: [/\/react@19\.1\.0\/\+esm$/u, reactEntry],
    forbiddenRequests: [/\/react@[^/]+\/(?:package\.json|index\.js|cjs\/)/u],
    forbiddenWarnings: duplicateReports,
  },
  // Both packages as published files give one React too, with no CDN build of it.
  {
    id: "build-settings-react-and-react-dom-published-jsdelivr-auto",
    provider: "jsdelivr-auto",
    pluginOptions: {
      packages: { "react-dom": { mode: "published" }, react: { mode: "published" } },
    },
    source,
    versions,
    expected: { html: "<b>42</b>", pipeable: "undefined" },
    inputs: [/\/react-dom@19\.1\.0\/server\.browser\.js$/u],
    uniqueInputs: [/\/react@19\.1\.0\/index\.js$/u, reactEntry],
    forbiddenWarnings: duplicateReports,
  },
];

/** Proves the report of two builds for a package whose `build` settings differ from those of the package that imports it, with the `packages` entry that the report names, and that a different `mode` gives one React with no report. */
export const buildSettingsCases = [...esmShTargetCases, ...jsdelivrModeCases];
