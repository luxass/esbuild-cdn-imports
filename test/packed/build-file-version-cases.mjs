// Cases for a version that enters the bundle by the path of a build file. esm.sh's build of
// `react-dom` names React as /react@<version>/es2022/react.mjs, with the version of `react-dom`
// itself. Such a path is a file and no package request, so the plugin uses it as written. It
// records the version, so the build reports a second React when the app holds another one.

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

// The build file that holds React's hook dispatcher, at any version.
const reactBuildFile = /(?<!\/@[\w.-]+)\/react@[^/]+\/es2022\/react\.mjs$/u;

/** Proves that the build reports a second version of a shared package that a CDN build names by build file path. */
export const buildFileVersionCases = [
  // The app pins React 19.1.0 and the renderer 19.0.0. The renderer's build names React 19.0.0
  // by path, so the bundle has two Reacts and the hook finds no dispatcher. The report names
  // the pin that matches the path.
  {
    id: "build-file-version-two-reacts-esm",
    provider: "esm",
    source: reactHooksSource,
    versions: { react: "19.1.0", "react-dom": "19.0.0" },
    expected: reactHooksResult,
    inputs: [/\/react@19\.1\.0\/es2022\/react\.mjs$/u, /\/react@19\.0\.0\/es2022\/react\.mjs$/u],
    requiredWarnings: [
      /^Two versions of one package are in the bundle: react@19\.1\.0, which fixture\.js imports, and react@19\.0\.0, which react-dom@19\.0\.0 imports\..* add versions: \{ "react": "19\.0\.0" \} to the plugin options\./u,
    ],
    pluginLimitation: /Cannot read properties of null \(reading 'useState'\)/u,
  },
  // The pin from the report gives one React, and the hook renders.
  {
    id: "build-file-version-two-reacts-esm-pin-from-report-control",
    provider: "esm",
    source: reactHooksSource,
    versions: { react: "19.0.0", "react-dom": "19.0.0" },
    expected: reactHooksResult,
    uniqueInputs: [reactBuildFile],
    forbiddenWarnings: [/^Two versions of one package are in the bundle/u],
  },
];
