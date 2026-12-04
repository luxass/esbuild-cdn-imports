// Cases for the `cache` option. Each case builds from a directory of its own, as the lockfile
// cases do (`lockfile` below only asks `build-case.mjs` for that directory and for two builds).
// `cache: ".cdn-cache"` is then a directory that no other case shares. Each build makes a new
// plugin instance, so only the disk cache carries answers from the first build to the second.
// The report of a case holds the requests of the first build as `firstBuildRequests`.

// The module that holds React's hook dispatcher, as in `lockfile-cases.mjs`.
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
const cdnBuildProviders = ["esm", "jsdelivr-auto", "unpkg-esm"];
const publishedProviders = ["esm-published", "jsdelivr-raw", "unpkg-raw"];

// Any request at all.
const anyRequest = /./u;
// The request that asks a CDN what a tag or range means, as in `lockfile-cases.mjs`.
const tagOrRangeRequest = /@(?!\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\/)[^/@]+\/package\.json$/u;

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
];

// A zustand store renders with React's hooks: it fails with two copies of React.
const zustandApp = {
  projectDependencies: { zustand: "^5.0.0" },
  source: `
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
  `,
  expected: { html: "<b>4</b>", count: 5 },
  forbiddenWarnings: duplicateReports,
};

const cacheDirectory = ".cdn-cache";

export const responseCacheCases = [
  // The second build of a project with a lockfile and a warm disk cache makes no request: the
  // lockfile answers every tag and range, and the cache every file of an exact version. CDN
  // builds name every file by its exact version.
  ...cdnBuildProviders.map((provider) => ({
    id: `response-cache-second-build-zustand-react-${provider}`,
    provider,
    ...zustandApp,
    pluginOptions: { lockfile: true, cache: cacheDirectory },
    uniqueInputs: [reactCore[provider]],
    forbiddenRequests: [anyRequest],
    allowNoRequests: true,
    lockfile: { buildTwice: true, unchanged: true },
  })),

  // Published files: the second build asks no CDN what a tag or range means, and requests no
  // file that the first build downloaded. A search for an omitted extension asks again for the
  // candidates that did not exist, because a 404 is never kept.
  ...publishedProviders.map((provider) => ({
    id: `response-cache-second-build-zustand-react-${provider}`,
    provider,
    ...zustandApp,
    pluginOptions: { lockfile: true, cache: cacheDirectory },
    uniqueInputs: [reactCore[provider]],
    forbiddenRequests: [tagOrRangeRequest],
    onlyFailedRequestsAgain: true,
    allowNoRequests: true,
    lockfile: { buildTwice: true, unchanged: true },
  })),

  // rxjs as published files: hundreds of files, and subdirectories with a package.json of their own.
  {
    id: "response-cache-second-build-rxjs-unpkg-raw",
    provider: "unpkg-raw",
    pluginOptions: { lockfile: true, cache: cacheDirectory },
    source: `
      import { of } from "rxjs";
      import { map, toArray } from "rxjs/operators";
      of(1, 2, 3).pipe(map((value) => value * 2), toArray()).subscribe((values) => {
        globalThis.smokeResult = values;
      });
    `,
    expected: [2, 4, 6],
    forbiddenRequests: [tagOrRangeRequest],
    onlyFailedRequestsAgain: true,
    allowNoRequests: true,
    lockfile: { buildTwice: true, unchanged: true },
  },

  // CI: the second build has `offline: true`, and builds from the lockfile and the cache alone.
  ...cdnBuildProviders.map((provider) => ({
    id: `response-cache-offline-zustand-react-${provider}`,
    provider,
    ...zustandApp,
    pluginOptions: { lockfile: true, cache: cacheDirectory },
    uniqueInputs: [reactCore[provider]],
    forbiddenRequests: [anyRequest],
    allowNoRequests: true,
    lockfile: {
      buildTwice: true,
      secondBuildPluginOptions: {
        lockfile: { frozen: true },
        cache: { dir: cacheDirectory, offline: true },
      },
      unchanged: true,
    },
  })),

  // An offline build with an empty cache fails on its first request, and makes none.
  {
    id: "response-cache-offline-empty-cache-esm",
    provider: "esm",
    pluginOptions: { cache: { dir: cacheDirectory, offline: true } },
    source: 'import ms from "ms@2.1.3"; console.log(ms("2h"));',
    deny: /^Refused to request https:\/\/esm\.sh\/ms@2\.1\.3\?target=es2022: the "cache\.offline" option allows no network request, and the cache in .*\.cdn-cache has no answer for this URL\./u,
    forbiddenRequests: [anyRequest],
    allowNoRequests: true,
    lockfile: { unchanged: true },
  },
];
