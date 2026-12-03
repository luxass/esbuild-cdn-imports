// Cases for the `packageJson` option. A case with `projectDependencies` builds from a directory
// of its own, and `build-case.mjs` writes those dependencies into the `package.json` there. An
// import in the app with no version and no `versions` pin then requests the range that this
// file declares, where the other cases request `latest`.
//
// The order under test: a `versions` pin, the version in the import, the project's range, and
// then `latest`. The project's range is the request of the app's own import only. A library
// gets the same version through the rule "one version per package", where its own request
// allows that version.

// A module of `name` at a version that matches `version`, in every provider's URL shape, but
// not a module of a scoped package such as @emotion/react.
function packageAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@${version}(?:[/?]|$)`, "u");
}

// A module of `name` at any other version, or at a tag or a range.
function packageNotAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@(?!${version}(?:[/?]|$))`, "u");
}

// The request that asks a CDN what a tag or range means. `new URL` writes `^` as `%5E`.
function versionRequest(name, requested) {
  const range = requested.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&").replace("\\^", "(?:\\^|%5E)");
  return new RegExp(`/${name}@${range}/package\\.json$`, "u");
}

// The module that holds React's hook dispatcher. esm.sh keeps it in a build file, jsDelivr in
// the package's `+esm` build, and esm.unpkg.com in the package root URL. The published files
// keep it in the production file of `cjs/`, which esm.sh serves with `?raw`.
const reactBuildCore = {
  esm: /(?<!\/@[\w.-]+)\/react@[^/]+\/(?:[\w-]+\/)+react\.mjs$/u,
  "jsdelivr-auto": /(?<!\/@[\w.-]+)\/react@[^/]+\/\+esm$/u,
  "unpkg-esm": /(?<!\/@[\w.-]+)\/react@[^/?]+(?:\?.*)?$/u,
};
const reactPublishedCore =
  /(?<!\/@[\w.-]+)\/react@[^/]+\/cjs\/react\.production(?:\.min)?\.js(?:\?raw(?:=true)?)?$/u;
const reactCore = {
  ...reactBuildCore,
  "esm-published": reactPublishedCore,
  "jsdelivr-raw": reactPublishedCore,
  "unpkg-raw": reactPublishedCore,
};

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
];

// React 18.3.1 is the last release of its line, so `^18` means that version on every CDN.
const react18 = "18\\.3\\.1";
const react18Project = { react: "^18", "react-dom": "^18" };

// The assertions of a bundle that holds React 18 and no other React: the project's range was
// asked, `latest` was not, and one module holds the dispatcher.
function onlyReact18(provider) {
  return {
    inputs: [packageAt("react", react18), packageAt("react-dom", react18)],
    uniqueInputs: [reactCore[provider]],
    excludedInputs: [packageNotAt("react", react18), packageNotAt("react-dom", react18)],
    requiredRequests: [versionRequest("react", "^18"), versionRequest("react-dom", "^18")],
    forbiddenRequests: [versionRequest("react", "latest"), versionRequest("react-dom", "latest")],
    forbiddenWarnings: duplicateReports,
  };
}

// A hook reads the dispatcher that the renderer sets on its own React copy, so the render fails
// with two copies of React. `describeVersion` is an expression over React's `version` export.
function hookSource(describeVersion) {
  return `
    import { createElement, useMemo, useState, version } from "react";
    import { renderToString } from "react-dom/server";
    function App({ increment }) {
      const [count] = useState(4);
      const total = useMemo(() => count + increment, [count, increment]);
      return createElement("output", { "data-total": total }, "total");
    }
    globalThis.smokeResult = {
      html: renderToString(createElement(App, { increment: 3 })),
      react: ${describeVersion},
    };
  `;
}
const hookHtml = '<output data-total="7">total</output>';
const versionLine = 'version.split(".").slice(0, 2).join(".")';

// zustand's hook reads the dispatcher of the React that zustand imports.
const zustandSource = `
  import { createElement, version } from "react";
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
  globalThis.smokeResult = {
    html,
    count: useCounter.getState().count,
    react: ${versionLine},
  };
`;
const zustandResult = (react) => ({ html: "<b>4</b>", count: 5, react });

// jsDelivr and esm.unpkg.com made their builds of this release when React 19.0.0 was the
// newest, and name that exact version. esm.sh names the peer range, `react@>=18.0.0`. The
// published files declare that range as a peer dependency.
const zustandProject = { zustand: "5.0.3" };

// The request for the `package.json` of zustand, where zustand is a CDN build. The plugin makes
// it only when a URL in the build names a React of another major version than the bundle has.
const zustandManifestRequest = /\/zustand@5\.0\.3\/package\.json$/u;
const zustandBuildProviders = {
  // esm.sh's build names the range, so the plugin has nothing to ask.
  esm: { forbiddenRequests: [zustandManifestRequest] },
  // These builds name React 19.0.0 beside the project's React 18. The plugin reads zustand's
  // peer range, `>=18.0.0`, which accepts React 18, so the bundle keeps one React.
  "jsdelivr-auto": { requiredRequests: [zustandManifestRequest] },
  "unpkg-esm": { requiredRequests: [zustandManifestRequest] },
};

// The project asks for the patch line 19.1. The newest React is later than that.
const react191 = "19\\.1\\.\\d+";
const react191Project = { react: "~19.1.0", "react-dom": "~19.1.0" };

/** Proves that an app gets the versions that its `package.json` declares, and where a pin, a version in the import, and `packageJson: false` win over them. */
export const projectVersionCases = [
  // The project lists React 18. The newest React is 19 or later, which the other cases get.
  ...["esm", "esm-published", "jsdelivr-auto", "jsdelivr-raw", "unpkg-raw", "unpkg-esm"].map(
    (provider) => ({
      id: `project-range-react-18-hooks-${provider}`,
      provider,
      projectDependencies: react18Project,
      source: hookSource(versionLine),
      expected: { html: hookHtml, react: "18.3" },
      ...onlyReact18(provider),
    }),
  ),

  // The app pins nothing. zustand allows React 18: it names that range in esm.sh's build and
  // in the published files, and it declares it in the `package.json` that the plugin reads for
  // a build of jsDelivr or esm.unpkg.com. So zustand gets the project's React, and the bundle
  // has one.
  ...["esm", "esm-published", "jsdelivr-auto", "jsdelivr-raw", "unpkg-raw", "unpkg-esm"].map(
    (provider) => {
      const react18 = onlyReact18(provider);
      const zustandBuild = zustandBuildProviders[provider] ?? {};
      return {
        id: `project-range-zustand-react-18-${provider}`,
        provider,
        projectDependencies: { ...react18Project, ...zustandProject },
        source: zustandSource,
        expected: zustandResult("18.3"),
        ...react18,
        inputs: [...react18.inputs, packageAt("zustand", "5\\.0\\.3")],
        requiredRequests: [...react18.requiredRequests, ...(zustandBuild.requiredRequests ?? [])],
        forbiddenRequests: [
          ...react18.forbiddenRequests,
          ...(zustandBuild.forbiddenRequests ?? []),
        ],
      };
    },
  ),
  // The control requests the published files of zustand, which name the range themselves.
  {
    id: "project-range-zustand-react-18-jsdelivr-auto-published-zustand-control",
    provider: "jsdelivr-auto",
    projectDependencies: { ...react18Project, ...zustandProject },
    pluginOptions: { packages: { zustand: { mode: "published" } } },
    source: zustandSource,
    expected: zustandResult("18.3"),
    ...onlyReact18("jsdelivr-auto"),
  },

  // A `versions` pin of React 18 beside a build that names React 19.0.0: the pin applies,
  // because zustand's declared range accepts it. The project declares nothing here.
  ...["jsdelivr-auto", "unpkg-esm"].map((provider) => ({
    id: `project-range-zustand-react-18-pinned-${provider}`,
    provider,
    versions: { react: "18.3.1", "react-dom": "18.3.1", zustand: "5.0.3" },
    source: zustandSource,
    expected: zustandResult("18.3"),
    inputs: [packageAt("react", react18), packageAt("zustand", "5\\.0\\.3")],
    uniqueInputs: [reactCore[provider]],
    excludedInputs: [packageNotAt("react", react18), packageNotAt("react-dom", react18)],
    requiredRequests: [zustandManifestRequest],
    forbiddenWarnings: [...duplicateReports, /^"versions" pins react/u],
  })),

  // The exact version in a build of zustand is on the major line of the project's React, so
  // the project's version replaces it. The bundle has one React, and it is not the newest.
  ...["esm", "jsdelivr-auto", "unpkg-esm"].map((provider) => ({
    id: `project-range-zustand-react-19-1-${provider}`,
    provider,
    projectDependencies: { ...react191Project, ...zustandProject },
    source: zustandSource,
    expected: zustandResult("19.1"),
    inputs: [packageAt("react", react191), packageAt("zustand", "5\\.0\\.3")],
    uniqueInputs: [reactBuildCore[provider]],
    excludedInputs: [packageNotAt("react", react191), packageNotAt("react-dom", react191)],
    requiredRequests: [versionRequest("react", "~19.1.0")],
    // The same major line needs no look at what zustand declares.
    forbiddenRequests: [versionRequest("react", "latest"), zustandManifestRequest],
    forbiddenWarnings: duplicateReports,
  })),

  // A `versions` pin wins over the project's range, and the range is not asked.
  ...["esm", "jsdelivr-auto", "unpkg-raw"].map((provider) => ({
    id: `project-range-versions-pin-wins-${provider}`,
    provider,
    projectDependencies: react18Project,
    versions: { react: "19.1.0", "react-dom": "19.1.0" },
    source: hookSource(versionLine),
    expected: { html: hookHtml, react: "19.1" },
    inputs: [packageAt("react", "19\\.1\\.0"), packageAt("react-dom", "19\\.1\\.0")],
    uniqueInputs: [reactCore[provider]],
    excludedInputs: [packageNotAt("react", "19\\.1\\.0"), packageNotAt("react-dom", "19\\.1\\.0")],
    forbiddenRequests: [versionRequest("react", "^18"), versionRequest("react", "latest")],
    forbiddenWarnings: duplicateReports,
  })),

  // A version in the import wins over the project's range.
  {
    id: "project-range-import-version-wins-jsdelivr-auto",
    provider: "jsdelivr-auto",
    projectDependencies: { ms: "2.0.0" },
    source: 'import ms from "ms@2.1.3"; globalThis.smokeResult = ms("2h");',
    expected: 7_200_000,
    inputs: [packageAt("ms", "2\\.1\\.3")],
    excludedInputs: [packageNotAt("ms", "2\\.1\\.3")],
    forbiddenWarnings: duplicateReports,
  },

  // `packageJson: false` reads no file, so the imports mean `latest`, which is not React 18.
  ...["esm", "jsdelivr-auto"].map((provider) => ({
    id: `project-range-off-${provider}`,
    provider,
    projectDependencies: react18Project,
    pluginOptions: { packageJson: false },
    source: hookSource('version.startsWith("18.")'),
    expected: { html: hookHtml, react: false },
    uniqueInputs: [reactCore[provider]],
    excludedInputs: [packageAt("react", "18\\.\\d+\\.\\d+")],
    requiredRequests: [versionRequest("react", "latest"), versionRequest("react-dom", "latest")],
    forbiddenRequests: [versionRequest("react", "^18")],
    forbiddenWarnings: duplicateReports,
  })),

  // An `npm:` alias names the package that is really published.
  {
    id: "project-range-npm-alias-jsdelivr-auto",
    provider: "jsdelivr-auto",
    projectDependencies: { duration: "npm:ms@~2.0.0" },
    source: 'import ms from "duration"; globalThis.smokeResult = ms("2h");',
    expected: 7_200_000,
    inputs: [packageAt("ms", "2\\.0\\.\\d+")],
    excludedInputs: [packageNotAt("ms", "2\\.0\\.\\d+"), /\/duration@/u],
    requiredRequests: [versionRequest("ms", "~2.0.0")],
    forbiddenRequests: [/\/duration@/u],
  },

  // `events` is also the name of a Node builtin. The project declares it, so in a browser build
  // the import means the npm package. Without the entry the import stays external.
  ...["esm", "jsdelivr-auto", "unpkg-raw"].map((provider) => ({
    id: `project-range-builtin-name-events-${provider}`,
    provider,
    projectDependencies: { events: "^3.3.0" },
    source: `
      import EventEmitter from "events";
      const emitter = new EventEmitter();
      const seen = [];
      emitter.on("ping", (value) => seen.push(value));
      emitter.once("ping", (value) => seen.push(-value));
      emitter.emit("ping", 1);
      emitter.emit("ping", 2);
      globalThis.smokeResult = { seen, listeners: emitter.listenerCount("ping") };
    `,
    expected: { seen: [1, -1, 2], listeners: 1 },
    inputs: [packageAt("events", "3\\.\\d+\\.\\d+")],
    requiredRequests: [versionRequest("events", "^3.3.0")],
  })),

  // A range that a CDN cannot resolve counts as not declared, so the import means `latest`.
  ...["workspace:*", "catalog:"].map((range) => ({
    id: `project-range-not-declared-${range.replace(/\W+/gu, "-").replace(/-$/u, "")}-esm`,
    provider: "esm",
    projectDependencies: { ms: range },
    source: 'import ms from "ms"; globalThis.smokeResult = ms("2h");',
    expected: 7_200_000,
    inputs: [packageAt("ms", "\\d+\\.\\d+\\.\\d+")],
    requiredRequests: [versionRequest("ms", "latest")],
  })),
];
