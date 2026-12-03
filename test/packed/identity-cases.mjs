const jsdelivr = "https://cdn.jsdelivr.net/npm";

// Each pattern matches the module that holds a package's state, in every provider's URL shape:
// the jsDelivr package root, a file-specific entry, or an esm.sh build file.
const preactCore =
  /\/preact@[^/]+\/(?:\+esm|(?:[\w-]+\/)+preact\.(?:module\.js|mjs)(?:\/\+esm)?)$/u;
const reactCore = /\/react@[^/]+\/(?:\+esm|index\.js|(?:[\w-]+\/)+react\.mjs)$/u;
const vueReactivityCore =
  /\/@vue\/reactivity@[^/]+\/(?:\+esm|(?:[\w-]+\/)+reactivity\.(?:esm-bundler\.js|mjs))$/u;

// Hooks read the component that their own Preact core is rendering; a second core leaves it unset.
const preactSource = `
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
const preactResult = "7,9";

// Controls import jsDelivr's own URLs: they separate a provider fault from the plugin's module ID.
function preactUrlSource(version) {
  return preactSource
    .replace('from "preact"', `from "${jsdelivr}/preact@${version}/+esm"`)
    .replace('from "preact/hooks"', `from "${jsdelivr}/preact@${version}/hooks/+esm"`);
}

// jsDelivr resolves the range to this version, and its hooks build imports the same exact root.
const preactFloatingVersion = "10.26.10";
const preactFloatingRoot = /\/preact@10\.26\.\d+\/\+esm$/u;
const preactNodeVersion = "10.26.9";
const preactNodeRoot = /\/preact@10\.26\.9\/\+esm$/u;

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
// This release declares the peer range preact@10.x, which cannot move to Preact 11 if a provider
// builds it again.
const signalsVersion = "1.3.2";
// jsDelivr's build imports /npm/@preact/signals-core@1.8.0/+esm; raw UNPKG uses the same version.
const signalsCoreVersion = "1.8.0";
// jsDelivr's build imports /npm/preact@10.25.4/+esm and /npm/preact@10.25.4/hooks/+esm.
const signalsJsdelivrPreact = "10.25.4";
// esm.sh's build imports /preact@10.x?target=es2022 and /preact@10.x/hooks?target=es2022. Only the
// same range is sure to resolve to the same version, so the app's pin is that range.
const signalsEsmPreact = "10.x";

// React hooks read a dispatcher that the renderer sets on its own React copy.
const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };
const reactSource = `
  import { createElement, useMemo, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = renderToString(createElement(App, { increment: 3 }));
`;
const reactResult = '<output data-total="7">total</output>';
const reactRoot = /\/react@19\.1\.0\/\+esm$/u;

// A ref subscribes the active effect of its own reactivity copy; Vue's watcher runs in Vue's copy.
const vueVersions = {
  vue: "3.5.13",
  "@vue/reactivity": "3.5.13",
  "@vue/runtime-core": "3.5.13",
  "@vue/runtime-dom": "3.5.13",
  "@vue/shared": "3.5.13",
};
const vueSource = `
  import { computed, nextTick, watchEffect } from "vue";
  import { ref } from "@vue/reactivity";
  globalThis.smokeResult = (async () => {
    const count = ref(3);
    const doubled = computed(() => count.value * 2);
    const observed = [];
    watchEffect(() => observed.push(doubled.value));
    count.value = 7;
    await nextTick();
    return observed;
  })();
`;
const vueResult = [6, 14];

/** Covers stateful packages that an app and a library must load as one shared instance. */
export const identityCases = [
  // A range pin must become the exact package root that jsDelivr's hooks build imports.
  {
    id: "jsdelivr-esm-identity-preact-floating",
    provider: "jsdelivr-esm",
    versions: { preact: "~10.26.0" },
    source: preactSource,
    expected: preactResult,
    uniqueInputs: [preactFloatingRoot, preactCore],
  },
  {
    id: "jsdelivr-esm-identity-preact-floating-canonical-url",
    provider: "jsdelivr-esm",
    source: preactUrlSource(preactFloatingVersion),
    expected: preactResult,
    uniqueInputs: [preactFloatingRoot, preactCore],
  },

  // Node export conditions select dist/preact.mjs, which jsDelivr's builds never import.
  {
    id: "jsdelivr-esm-identity-preact-node",
    provider: "jsdelivr-esm",
    platform: "node",
    format: "cjs",
    versions: { preact: preactNodeVersion },
    source: preactSource,
    expected: preactResult,
    uniqueInputs: [preactNodeRoot, preactCore],
  },
  {
    id: "jsdelivr-esm-identity-preact-node-canonical-url",
    provider: "jsdelivr-esm",
    platform: "node",
    format: "cjs",
    source: preactUrlSource(preactNodeVersion),
    expected: preactResult,
    uniqueInputs: [preactNodeRoot, preactCore],
  },

  // A library with a Preact peer dependency, rendered by the app's own Preact import.
  {
    id: "jsdelivr-esm-identity-signals",
    provider: "jsdelivr-esm",
    versions: { "@preact/signals": signalsVersion, preact: signalsJsdelivrPreact },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [/\/preact@10\.25\.4\/\+esm$/u, preactCore],
  },
  {
    id: "esm-identity-signals",
    provider: "esm",
    versions: { "@preact/signals": signalsVersion, preact: signalsEsmPreact },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [preactCore],
  },
  {
    id: "unpkg-raw-identity-signals",
    provider: "unpkg-raw",
    // Raw files keep bare imports, so the plugin applies these pins to the library's imports too.
    versions: {
      "@preact/signals": signalsVersion,
      "@preact/signals-core": signalsCoreVersion,
      preact: signalsJsdelivrPreact,
    },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [/\/preact@10\.25\.4\/dist\/preact\.module\.js$/u, preactCore],
  },

  // A renderer package that imports the React package the app also imports.
  {
    id: "jsdelivr-esm-identity-react",
    provider: "jsdelivr-esm",
    versions: reactVersions,
    source: reactSource,
    expected: reactResult,
    uniqueInputs: [reactRoot, reactCore],
  },
  {
    id: "jsdelivr-esm-identity-react-canonical-url",
    provider: "jsdelivr-esm",
    source: reactSource
      .replace('from "react"', `from "${jsdelivr}/react@19.1.0/+esm"`)
      .replace('from "react-dom/server"', `from "${jsdelivr}/react-dom@19.1.0/server/+esm"`),
    expected: reactResult,
    uniqueInputs: [reactRoot, reactCore],
  },
  {
    id: "esm-identity-react",
    provider: "esm",
    versions: reactVersions,
    source: reactSource,
    expected: reactResult,
    uniqueInputs: [reactCore],
  },
  {
    id: "unpkg-raw-identity-react",
    provider: "unpkg-raw",
    versions: reactVersions,
    source: reactSource,
    expected: reactResult,
    uniqueInputs: [/\/react@19\.1\.0\/cjs\/react\.production\.js$/u, reactCore],
  },

  // A framework and one of its own dependencies, both imported by the app.
  {
    id: "jsdelivr-esm-identity-vue",
    provider: "jsdelivr-esm",
    versions: vueVersions,
    source: vueSource,
    expected: vueResult,
    uniqueInputs: [/\/@vue\/reactivity@3\.5\.13\/\+esm$/u, vueReactivityCore],
  },
  {
    id: "esm-identity-vue",
    provider: "esm",
    versions: vueVersions,
    source: vueSource,
    expected: vueResult,
    uniqueInputs: [vueReactivityCore],
  },
  {
    id: "unpkg-raw-identity-vue",
    provider: "unpkg-raw",
    versions: vueVersions,
    source: vueSource,
    expected: vueResult,
    uniqueInputs: [
      /\/@vue\/reactivity@3\.5\.13\/dist\/reactivity\.esm-bundler\.js$/u,
      vueReactivityCore,
    ],
  },
];
