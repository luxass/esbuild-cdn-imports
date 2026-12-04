// Cases for an app that pins nothing but the library under test. The app's own imports of the
// shared package (React, Preact, lit-html) mean the tag `latest`. Each CDN names that package in
// its build of the library in its own way: esm.sh by the library's range, jsDelivr and
// esm.unpkg.com by the exact version that was the newest when they made the build. The plugin
// gives both requests one exact version, so the bundle holds one copy.
//
// These cases float with `latest`, so no assertion names a version of the shared package.

// The three ways in which a CDN builds the library and names the shared package.
const buildProviders = ["esm", "jsdelivr-auto", "unpkg-esm"];

// Each pattern matches the module that holds a package's state. esm.sh keeps it in a build file,
// jsDelivr in the package's `+esm` build, and esm.unpkg.com in the package root URL. None
// matches a file of a scoped package such as @emotion/react.
const sharedCores = {
  react: {
    esm: /(?<!\/@[\w.-]+)\/react@[^/]+\/(?:[\w-]+\/)+react\.mjs$/u,
    "jsdelivr-auto": /(?<!\/@[\w.-]+)\/react@[^/]+\/\+esm$/u,
    "unpkg-esm": /(?<!\/@[\w.-]+)\/react@[^/?]+(?:\?.*)?$/u,
  },
  preact: {
    esm: /(?<!\/@[\w.-]+)\/preact@[^/]+\/(?:[\w-]+\/)+preact\.mjs$/u,
    "jsdelivr-auto": /(?<!\/@[\w.-]+)\/preact@[^/]+\/\+esm$/u,
    "unpkg-esm": /(?<!\/@[\w.-]+)\/preact@[^/?]+(?:\?.*)?$/u,
  },
  "lit-html": {
    esm: /\/lit-html@[^/]+\/(?:[\w-]+\/)+lit-html\.mjs$/u,
    "jsdelivr-auto": /\/lit-html@[^/]+\/\+esm$/u,
    "unpkg-esm": /\/lit-html@[^/?]+(?:\?.*)?$/u,
  },
};

// The plugin reports a package that the bundle contains twice. A case that must have one copy
// also asserts that neither report appears.
const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
];

// Every module ID names an exact version: no tag and no range of the shared package remains.
function floatingVersionsOf(packageName) {
  const name = packageName.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
  return new RegExp(
    `(?<!/@[\\w.-]+)/${name}@(?!\\d+\\.\\d+\\.\\d+(?:[-+][\\w.+-]+)?(?:[/?]|$))`,
    "u",
  );
}

// React hooks read a dispatcher that the renderer sets on its own React copy, so each probe
// fails with two copies of React.
const hookLibraries = {
  zustand: {
    // jsDelivr built this release when React 19.0.0 was the newest, and names that version.
    versions: { zustand: "5.0.3" },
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
  },
  // Its builds also name `use-sync-external-store` and `dequal`, which the app does not import.
  swr: {
    versions: { swr: "2.3.3" },
    source: `
      import { createElement } from "react";
      import { renderToString } from "react-dom/server";
      import useSWR, { SWRConfig, unstable_serialize } from "swr";
      const key = ["user", 7];
      function Probe() {
        const { data } = useSWR(key, () => "fetched");
        return createElement("i", null, data);
      }
      const fallback = { [unstable_serialize(key)]: "probe" };
      const tree = createElement(SWRConfig, { value: { fallback } }, createElement(Probe));
      globalThis.smokeResult = { html: renderToString(tree), key: unstable_serialize(key) };
    `,
    expected: { html: "<i>probe</i>", key: '@"user",7,' },
  },
  jotai: {
    versions: { jotai: "2.12.3" },
    source: `
      import { Provider, atom, createStore, useAtomValue } from "jotai";
      import { createElement } from "react";
      import { renderToString } from "react-dom/server";
      const countAtom = atom(2);
      const doubledAtom = atom((get) => get(countAtom) * 2);
      const store = createStore();
      store.set(countAtom, 21);
      function Probe() {
        return createElement("i", null, useAtomValue(doubledAtom));
      }
      globalThis.smokeResult = {
        html: renderToString(createElement(Provider, { store }, createElement(Probe))),
        value: store.get(doubledAtom),
      };
    `,
    expected: { html: "<i>42</i>", value: 42 },
  },
};

const hookLibraryCases = Object.entries(hookLibraries).flatMap(([name, library]) =>
  buildProviders.map((provider) => ({
    id: `unpinned-${name}-react-${provider}`,
    provider,
    ...library,
    uniqueInputs: [sharedCores.react[provider]],
    excludedInputs: [floatingVersionsOf("react"), floatingVersionsOf("react-dom")],
    forbiddenWarnings: duplicateReports,
  })),
);

// The renderer and the app import React; neither is pinned.
const reactDomServerSource = `
  import { createElement, useMemo, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = renderToString(createElement(App, { increment: 3 }));
`;
const reactDomServerResult = '<output data-total="7">total</output>';

// The signal hooks run in the library's Preact, while the app's Preact renders the component.
const signalsSource = `
  import { h, render } from "preact";
  import { useComputed, useSignal } from "@preact/signals";
  globalThis.document = {};
  const container = { childNodes: [], firstChild: null };
  const observed = [];
  let count;
  function App({ start }) {
    count = useSignal(start);
    const doubled = useComputed(() => count.value * 2);
    observed.push(doubled.value);
    return null;
  }
  render(h(App, { start: 3 }), container);
  globalThis.smokeResult = (async () => {
    count.value = 7;
    // Preact defers the re-render that the signal schedules.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return observed;
  })();
`;
const signalsResult = [6, 14];

// `lit` re-exports `lit-html`, which keeps the template cache and registers its version once on
// `globalThis`. Two copies give two entries there, and `html` of one is not `html` of the other.
const litSource = `
  import { LitElement, css, html, unsafeCSS } from "lit";
  import { html as coreHtml } from "lit-html";
  class ProbeElement extends LitElement {
    static properties = { count: { type: Number }, label: { attribute: "aria-label" } };
    static styles = css\`:host { color: \${unsafeCSS("red")}; }\`;
  }
  const template = html\`<b class=\${"x"}>\${1}</b>\`;
  globalThis.smokeResult = {
    attributes: ProbeElement.observedAttributes,
    css: ProbeElement.styles.cssText,
    strings: [...template.strings],
    values: template.values,
    sameHtml: html === coreHtml,
    copies: [
      globalThis.litHtmlVersions.length,
      globalThis.reactiveElementVersions.length,
      globalThis.litElementVersions.length,
    ],
  };
`;
const litResult = {
  attributes: ["count", "aria-label"],
  css: ":host { color: red; }",
  strings: ["<b class=", ">", "</b>"],
  values: ["x", 1],
  sameHtml: true,
  copies: [1, 1, 1],
};
// The browser builds read the first two globals while they load, and the third to tell a
// constructed style sheet from a `css` result.
const litBanner =
  "globalThis.document = { createTreeWalker: () => ({}) }; globalThis.HTMLElement = class {}; globalThis.CSSStyleSheet = class {};";

// This release of the library declares the peer range preact@10.x, and jsDelivr's build of it
// names preact@10.25.4. The app's own import means `latest`, which is Preact 11. The two
// requests cannot share a version, so the bundle has two copies of Preact and the plugin
// reports them. The control adds the pin that the report names.
const signalsForPreact10 = { "@preact/signals": "1.3.2" };
const twoPreactVersionsReport =
  /^Two versions of one package are in the bundle: preact@11\.\d+\.\d+, which fixture\.js imports as preact@latest, and preact@10\.25\.4, which @preact\/signals@1\.3\.2 imports\..* add versions: \{ "preact": "10\.25\.4" \} to the plugin options\./u;
// The error of a signal hook that runs in a Preact other than the one that renders.
const secondPreactCopy = /Cannot read properties of undefined/u;

// An `import` gets jsDelivr's build and a `require()` gets the published file, so the bundle has
// the package twice and the plugin reports the two modes. The control adds the setting that the
// report names.
const importAndRequireSource = `
  import ms from "ms";
  const required = require("ms");
  globalThis.smokeResult = { imported: ms("2h"), required: required("2h"), same: ms === required };
`;
const twoModesReport =
  /^Two modes of one package are in the bundle: ms@\d+\.\d+\.\d+ as a CDN build, which fixture\.js imports, and as published files, which fixture\.js requires\..* add packages: \{ "ms": \{ mode: "published" \} \} to the plugin options\.$/u;

/** Proves that an app works without pins, and that the plugin reports the two cases in which a bundle has a package twice. */
export const unpinnedCases = [
  ...hookLibraryCases,

  {
    id: "unpinned-react-dom-server-react-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: reactDomServerSource,
    expected: reactDomServerResult,
    uniqueInputs: [sharedCores.react["jsdelivr-auto"]],
    excludedInputs: [floatingVersionsOf("react"), floatingVersionsOf("react-dom")],
    forbiddenWarnings: duplicateReports,
  },

  // Neither the library nor Preact is pinned.
  ...buildProviders.map((provider) => ({
    id: `unpinned-signals-preact-${provider}`,
    provider,
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [sharedCores.preact[provider]],
    excludedInputs: [floatingVersionsOf("preact"), floatingVersionsOf("@preact/signals")],
    forbiddenWarnings: duplicateReports,
  })),

  // Neither `lit` nor `lit-html` is pinned.
  ...buildProviders.map((provider) => ({
    id: `unpinned-lit-lit-html-${provider}`,
    provider,
    buildOptions: { banner: { js: litBanner } },
    source: litSource,
    expected: litResult,
    uniqueInputs: [sharedCores["lit-html"][provider]],
    excludedInputs: [floatingVersionsOf("lit"), floatingVersionsOf("lit-html")],
    forbiddenWarnings: duplicateReports,
  })),

  {
    id: "unpinned-report-two-versions-jsdelivr-auto",
    provider: "jsdelivr-auto",
    versions: signalsForPreact10,
    source: signalsSource,
    expected: signalsResult,
    // Before the bundle gets a second major version, the plugin reads what the library
    // declares. The peer range 10.x excludes Preact 11, so the report stays.
    requiredRequests: [/\/@preact\/signals@1\.3\.2\/package\.json$/u],
    requiredWarnings: [twoPreactVersionsReport],
    pluginLimitation: secondPreactCopy,
  },
  {
    id: "unpinned-report-two-versions-jsdelivr-auto-pin-from-report-control",
    provider: "jsdelivr-auto",
    versions: { ...signalsForPreact10, preact: "10.25.4" },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [sharedCores.preact["jsdelivr-auto"]],
    forbiddenWarnings: duplicateReports,
  },

  {
    id: "unpinned-report-two-modes-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: importAndRequireSource,
    expected: { imported: 7_200_000, required: 7_200_000, same: false },
    requiredWarnings: [twoModesReport],
  },
  {
    id: "unpinned-report-two-modes-jsdelivr-auto-setting-from-report-control",
    provider: "jsdelivr-auto",
    pluginOptions: { packages: { ms: { mode: "published" } } },
    source: importAndRequireSource,
    expected: { imported: 7_200_000, required: 7_200_000, same: true },
    forbiddenWarnings: duplicateReports,
  },
];
