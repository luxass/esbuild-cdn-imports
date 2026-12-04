// Cases for the `resolvePackage` option. The plugin calls the hook for every package request,
// before it selects the version and makes the plan: for an import in the app, for a bare import
// in a published file, and for a package URL in a CDN build. What the hook returns wins over
// the `versions` and `packages` options.
//
// A case record holds data only. So a case names its hook with `resolveHook`, and the function
// of that name is in resolve-hooks.mjs. The report of a case lists each call of the hook as
// `resolveHookCalls`: the request, and what the hook returned for it.

// A module of `name` at a version that matches `version`, in every provider's URL shape, but
// not a module of a scoped package such as @emotion/react.
function packageAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@${version}(?:[/?]|$)`, "u");
}

// A module of `name` at any other version, or at a tag or a range.
function packageNotAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@(?!${version}(?:[/?]|$))`, "u");
}

// Any module or request of `name`, at any version.
function anyOf(name) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@`, "u");
}

// The request that asks a CDN what a tag means.
function tagRequest(name, tag) {
  return new RegExp(`/${name}@${tag}/package\\.json$`, "u");
}

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
];

const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };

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

// The same render, with React's `version` export beside it.
const reactVersionSource = `
  import { createElement, useMemo, useState, version } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = {
    html: renderToString(createElement(App, { increment: 3 })),
    react: version,
  };
`;

// Matches React's entry in either form: jsDelivr's build or the published file.
const reactEntry = /\/react@[^/]+\/(?:\+esm|index\.js)$/u;

// React 18.3.1 is the last release of its line.
const react18 = "18\\.3\\.1";

// The hook answers `mode: "published"` for React. jsDelivr's build of the renderer names React
// by URL (/npm/react@19.1.0/+esm). The plugin asks the hook about that URL too, so the renderer
// and the app share React's published files, and the hooks find their dispatcher.
const publishedCases = [
  {
    id: "resolve-hook-mode-published-react-jsdelivr-auto",
    provider: "jsdelivr-auto",
    resolveHook: "reactPublished",
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\/\+esm$/u],
    uniqueInputs: [/\/react@19\.1\.0\/index\.js$/u, reactEntry],
    forbiddenRequests: [/\/react@[^/]+\/\+esm$/u],
    forbiddenWarnings: duplicateReports,
  },
];

// The hook answers `version: "18.3.1"` for React and its renderer. The app pins nothing, so
// without the hook each import means `latest`. No request asks a CDN what `latest` means, and
// the bundle holds React 18.3.1 only: as a CDN build of esm.sh and of jsDelivr, and as the
// published files of UNPKG.
const versionCases = [
  ...["esm", "jsdelivr-auto", "unpkg-raw"].map((provider) => ({
    id: `resolve-hook-version-react-18-${provider}`,
    provider,
    resolveHook: "react18",
    source: reactVersionSource,
    expected: { html: reactHooksResult, react: "18.3.1" },
    inputs: [packageAt("react", react18), packageAt("react-dom", react18)],
    excludedInputs: [packageNotAt("react", react18), packageNotAt("react-dom", react18)],
    forbiddenRequests: [tagRequest("react", "latest"), tagRequest("react-dom", "latest")],
    forbiddenWarnings: duplicateReports,
  })),
  // The version of the hook wins over a `versions` pin, and the pin is not applied on top.
  {
    id: "resolve-hook-version-wins-over-pin-jsdelivr-auto",
    provider: "jsdelivr-auto",
    resolveHook: "react18",
    source: reactVersionSource,
    versions: reactVersions,
    expected: { html: reactHooksResult, react: "18.3.1" },
    inputs: [packageAt("react", react18), packageAt("react-dom", react18)],
    excludedInputs: [packageNotAt("react", react18), packageNotAt("react-dom", react18)],
    forbiddenRequests: [packageAt("react", "19\\.1\\.0"), packageAt("react-dom", "19\\.1\\.0")],
    forbiddenWarnings: duplicateReports,
  },
];

// The `cdn` option is jsDelivr, and the hook answers `cdn: "esm"` for React. jsDelivr's build of
// the renderer names React by URL (/npm/react@19.1.0/+esm). The plugin asks the hook about that
// URL, so the renderer from jsDelivr and the app share esm.sh's build of React.
//
// The case does not run the other way round. esm.sh's build of the renderer names React by the
// path of a build file (/react@19.1.0/es2022/react.mjs). That is a file and no package request,
// so the plugin uses it as written and does not ask the hook.
const otherCdnCases = [
  {
    id: "resolve-hook-cdn-react-on-esm-jsdelivr-auto",
    provider: "jsdelivr-auto",
    resolveHook: "reactOnEsmSh",
    source: reactHooksSource,
    versions: reactVersions,
    expected: reactHooksResult,
    inputs: [
      /^https:\/\/esm\.sh\/react@19\.1\.0\/es2022\/react\.mjs$/u,
      /^https:\/\/cdn\.jsdelivr\.net\/npm\/react-dom@19\.1\.0\/server\/\+esm$/u,
    ],
    requiredRequests: [/^https:\/\/esm\.sh\/react@19\.1\.0\?target=es2022$/u],
    excludedInputs: [/^https:\/\/cdn\.jsdelivr\.net\/npm\/react@/u],
    forbiddenRequests: [/^https:\/\/cdn\.jsdelivr\.net\/npm\/react@/u],
    forbiddenWarnings: duplicateReports,
  },
];

// The hook answers with the URL of esm.sh's build for the target es2020. The `cdn` option is
// jsDelivr, and the plugin writes the target es2022 into its own esm.sh URLs. So the build file
// in the bundle shows that the module is the URL as written. The plugin selects no version for
// the import: it does not ask what `latest` means.
const urlCases = [
  {
    id: "resolve-hook-url-ms-jsdelivr-auto",
    provider: "jsdelivr-auto",
    resolveHook: "msByUrl",
    source: 'import ms from "ms"; globalThis.smokeResult = ms("2h");',
    expected: 7_200_000,
    inputs: [/^https:\/\/esm\.sh\/ms@2\.1\.3\/es2020\/ms\.mjs$/u],
    requiredRequests: [/^https:\/\/esm\.sh\/ms@2\.1\.3\?target=es2020$/u],
    forbiddenRequests: [/^https:\/\/cdn\.jsdelivr\.net\//u, tagRequest("ms", "latest")],
  },
];

// The hook answers `external: true` for React. The app's import stays as written. A CDN build
// of a library names React by URL, and that import becomes the bare name too. So the output
// imports `react`, no file of React is in the bundle, and the plugin requests nothing of React.
// These cases build ES module output and do not run it, because the sandbox has no React to
// import.
const externalAssertions = {
  resolveHook: "reactExternal",
  format: "esm",
  externalImports: ["react"],
  excludedInputs: [anyOf("react")],
  forbiddenRequests: [anyOf("react")],
};
const externalCases = [
  // jsDelivr's build of the renderer names /npm/react@19.1.0/+esm, and the build of
  // esm.unpkg.com names https://esm.unpkg.com/react@19.1.0.
  ...["jsdelivr-auto", "unpkg-esm"].map((provider) => ({
    id: `resolve-hook-external-react-${provider}`,
    provider,
    ...externalAssertions,
    source: `
      import { createElement } from "react";
      import { renderToString } from "react-dom/server";
      export const html = renderToString(createElement("b", null, "probe"));
    `,
    versions: { "react-dom": "19.1.0" },
    inputs: [packageAt("react-dom", "19\\.1\\.0")],
  })),
  // esm.sh's build of zustand names the range /react@>=18.0.0?target=es2022.
  {
    id: "resolve-hook-external-react-zustand-esm",
    provider: "esm",
    ...externalAssertions,
    source: `
      import { useState } from "react";
      import { create } from "zustand";
      export const useCounter = create(() => ({ count: 4 }));
      export { useState };
    `,
    versions: { zustand: "5.0.3" },
    inputs: [packageAt("zustand", "5\\.0\\.3")],
  },
];

// The hook reads the importer: only the library `debug` gets ms@2.1.2. The app pins ms@2.1.3,
// and the hook wins over that pin for the one importer. The importer is a published file on
// UNPKG, whose package the plugin reads from `package.json`. On esm.sh and jsDelivr it is a CDN
// build, whose package the plugin reads from the URL. The hook gives one package two versions,
// and the app imports that package, so each case requires the report of two versions.
const importerCases = ["esm", "jsdelivr-auto", "unpkg-raw"].map((provider) => ({
  id: `resolve-hook-importer-ms-for-debug-${provider}`,
  provider,
  resolveHook: "ms212ForDebug",
  source: `
    import debug from "debug";
    import ms from "ms";
    globalThis.smokeResult = { namespace: debug("probe:dummy").namespace, hour: ms("1h") };
  `,
  versions: { debug: "4.4.0", ms: "2.1.3" },
  expected: { namespace: "probe:dummy", hour: 3_600_000 },
  inputs: [packageAt("ms", "2\\.1\\.3"), packageAt("ms", "2\\.1\\.2")],
  requiredWarnings: [
    /^Two versions of one package are in the bundle: ms@2\.1\.3, which fixture\.js imports, and ms@2\.1\.2, which debug@4\.4\.0 imports\./u,
  ],
}));

/** Proves each field that the `resolvePackage` hook can return, on live CDNs, and a hook that decides by the importer. */
export const resolveHookCases = [
  ...publishedCases,
  ...versionCases,
  ...otherCdnCases,
  ...urlCases,
  ...externalCases,
  ...importerCases,
];
