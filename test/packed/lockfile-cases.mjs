// Cases for the `lockfile` option. A case with `lockfile` builds from a directory of its own,
// `case-projects/<case id>`, which is also esbuild's working directory. So `lockfile: true`
// names `cdn-imports-lock.json` in that directory, and no two cases share a lockfile.
//
// `build-case.mjs` reads these fields of `lockfile`:
// - `packages`: the entries of the lockfile that is there before the build.
// - `buildTwice`: build the project two times. The first build writes the lockfile. Every
//   assertion of the case is about the second build, and the report holds the requests of the
//   first build as `firstBuildRequests`.
// - `secondBuildPluginOptions`: plugin options for the second build only.
// - `expectedPackages`: entries that the lockfile must hold after the last build, as a pattern
//   for each exact version.
// - `unchanged`: the last build must leave the lockfile as it was.

// A module of `name` at a version that matches `version`, in every provider's URL shape, but
// not a module of a scoped package such as @emotion/react.
function packageAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@${version}(?:[/?]|$)`, "u");
}

// A module of `name` at any other version, or at a tag or a range.
function packageNotAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@(?!${version}(?:[/?]|$))`, "u");
}

// The request that asks a CDN what one tag or range means. `new URL` writes `^` as `%5E`.
function versionRequest(name, requested) {
  const range = requested.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&").replace("\\^", "(?:\\^|%5E)");
  return new RegExp(`/${name}@${range}/package\\.json$`, "u");
}

// The request that asks a CDN what any tag or range means: the `package.json` of a package
// whose version is not exact. The `package.json` of an exact version does not match, and
// neither does the `package.json` of a directory inside a package.
const tagOrRangeRequest = /@(?!\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\/)[^/@]+\/package\.json$/u;

const exactVersion = /^\d+\.\d+\.\d+$/u;

// The module that holds React's hook dispatcher. esm.sh keeps it in a build file, jsDelivr in
// the package's `+esm` build, and esm.unpkg.com in the package root URL. The published files
// keep it in the production file of `cjs/`, which esm.sh serves with `?raw`.
const reactPublishedCore =
  /(?<!\/@[\w.-]+)\/react@[^/]+\/cjs\/react\.production(?:\.min)?\.js(?:\?raw(?:=true)?)?$/u;
const reactCore = {
  esm: /(?<!\/@[\w.-]+)\/react@[^/]+\/(?:[\w-]+\/)+react\.mjs$/u,
  "jsdelivr-auto": /(?<!\/@[\w.-]+)\/react@[^/]+\/\+esm$/u,
  "unpkg-esm": /(?<!\/@[\w.-]+)\/react@[^/?]+(?:\?.*)?$/u,
  "esm-published": reactPublishedCore,
  "jsdelivr-raw": reactPublishedCore,
  "unpkg-raw": reactPublishedCore,
};

// Each CDN as a CDN build and as published files.
const cdnsInBothModes = Object.keys(reactCore);
// Each CDN in the mode that `auto` selects for a browser build.
const cdnsInAutoMode = ["esm", "jsdelivr-auto", "unpkg-raw"];

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
];

// zustand's hook reads the dispatcher of the React that zustand imports, so the render fails
// with two copies of React. The app pins nothing. React and the renderer mean `latest`, and the
// project declares a range for zustand. Each CDN names React in its build of zustand in its own
// way, and the published files of zustand declare a range for it.
const zustandSource = `
  import { createElement } from "react";
  import { renderToString } from "react-dom/server";
  import { create } from "zustand";
  const useCounter = create((set) => ({
    count: 4,
    increment: () => set((state) => ({ count: state.count + 1 })),
  }));
  function Probe() {
    return createElement("b", null, useCounter((state) => state.count));
  }
  const html = renderToString(createElement(Probe));
  useCounter.getState().increment();
  globalThis.smokeResult = { html, count: useCounter.getState().count };
`;
const zustandApp = {
  projectDependencies: { zustand: "^5.0.0" },
  source: zustandSource,
  expected: { html: "<b>4</b>", count: 5 },
  forbiddenWarnings: duplicateReports,
};
const zustandAppEntries = {
  "react@latest": exactVersion,
  "react-dom@latest": exactVersion,
  "zustand@^5.0.0": /^5\.\d+\.\d+$/u,
};

// A hook render with the version of the React that the app imports.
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

// React 18.3.1 is the last release of its line, and `latest` is a newer major version.
const react18 = "18\\.3\\.1";

export const lockfileCases = [
  // A floating import writes its entry: the tag is asked, and the answer is in the file.
  ...cdnsInAutoMode.map((provider) => ({
    id: `lockfile-writes-entry-ms-${provider}`,
    provider,
    pluginOptions: { lockfile: true },
    source: 'import ms from "ms"; globalThis.smokeResult = ms("2h");',
    expected: 7_200_000,
    inputs: [packageAt("ms", "\\d+\\.\\d+\\.\\d+")],
    requiredRequests: [versionRequest("ms", "latest")],
    lockfile: { expectedPackages: { "ms@latest": exactVersion } },
  })),

  // The second build of a project asks no CDN what a tag or range means, and adds nothing to
  // the file. The bundle still has one React, and the hook renders.
  ...cdnsInBothModes.map((provider) => ({
    id: `lockfile-second-build-zustand-react-${provider}`,
    provider,
    ...zustandApp,
    pluginOptions: { lockfile: true },
    uniqueInputs: [reactCore[provider]],
    forbiddenRequests: [tagOrRangeRequest],
    lockfile: { buildTwice: true, unchanged: true, expectedPackages: zustandAppEntries },
  })),

  // The file that a build writes is complete for a frozen build of the same project, as in CI.
  // esbuild decides the order of the requests in each build, so a range that shared a version
  // in the first build must have an entry too.
  ...cdnsInBothModes.map((provider) => ({
    id: `lockfile-frozen-second-build-zustand-react-${provider}`,
    provider,
    ...zustandApp,
    pluginOptions: { lockfile: true },
    uniqueInputs: [reactCore[provider]],
    forbiddenRequests: [tagOrRangeRequest],
    lockfile: {
      buildTwice: true,
      secondBuildPluginOptions: { lockfile: { frozen: true } },
      unchanged: true,
      expectedPackages: zustandAppEntries,
    },
  })),

  // The point of the file: the lockfile names React 18.3.1 for `latest`, and the CDN's `latest`
  // is a newer major version. The bundle holds React 18.3.1 and no other React, React's own
  // `version` export says so, and no CDN is asked what `latest` means.
  ...cdnsInBothModes.map((provider) => ({
    id: `lockfile-old-react-18-${provider}`,
    provider,
    pluginOptions: { lockfile: true },
    source: reactVersionSource,
    expected: { html: '<output data-total="7">total</output>', react: "18.3.1" },
    inputs: [packageAt("react", react18), packageAt("react-dom", react18)],
    uniqueInputs: [reactCore[provider]],
    excludedInputs: [packageNotAt("react", react18), packageNotAt("react-dom", react18)],
    forbiddenRequests: [versionRequest("react", "latest"), versionRequest("react-dom", "latest")],
    forbiddenWarnings: duplicateReports,
    lockfile: {
      packages: { "react@latest": "18.3.1", "react-dom@latest": "18.3.1" },
      expectedPackages: { "react@latest": /^18\.3\.1$/u, "react-dom@latest": /^18\.3\.1$/u },
    },
  })),

  // A frozen build fails on the import that has no entry. `ms` has an entry and is requested at
  // its exact version. React has none: the build names the entry and asks no CDN for it.
  ...cdnsInAutoMode.map((provider) => ({
    id: `lockfile-frozen-missing-entry-${provider}`,
    provider,
    pluginOptions: { lockfile: { frozen: true } },
    source: 'import ms from "ms"; import { version } from "react"; console.log(ms, version);',
    deny: /^Missing entry in the frozen lockfile: "react@latest" is not in .*cdn-imports-lock\.json\. .* run the build once without "frozen"\.$/u,
    forbiddenRequests: [tagOrRangeRequest, /(?<!\/@[\w.-]+)\/react@/u],
    lockfile: { packages: { "ms@latest": "2.1.3" }, unchanged: true },
  })),
];
