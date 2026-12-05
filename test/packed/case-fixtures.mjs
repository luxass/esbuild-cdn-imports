// Constants and helpers that several case files share.

// The VM has no `self`. Libraries that look for the global object fall back to
// `Function("return this")()`, which the VM forbids, so these cases define `self` as a
// browser does.
export const selfBanner = "globalThis.self = globalThis;";

// The VM has no abort API either. These probes never abort, so an inert one is enough.
export const abortBanner =
  "globalThis.AbortSignal = class {}; globalThis.AbortController = class { signal = { aborted: false, addEventListener() {}, removeEventListener() {} }; abort() {} };";

// esm.sh adds its Node `buffer` substitute to builds that mention `Buffer`. The substitute reads
// these browser globals while it loads; the probes never call them.
export const esmBufferBanner =
  "globalThis.btoa = globalThis.atob = (text) => text; globalThis.Blob = class {};";

export function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// React hooks read a dispatcher that the renderer sets on its own React copy, so this render
// fails when the app and the renderer load two copies.
export const reactHooksSource = `
  import { createElement, useMemo, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = renderToString(createElement(App, { increment: 3 }));
`;

export const reactHooksResult = '<output data-total="7">total</output>';

// Matches React's entry in either form: jsDelivr's build or the published file.
export const reactEntry = /\/react@[^/]+\/(?:\+esm|index\.js)$/u;

export const jsdelivr = "https://cdn.jsdelivr.net/npm";

// Hooks read the component that their own Preact core is rendering; a second core leaves it unset.
export const preactSource = `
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

export const preactResult = "7,9";

// The signal hooks run in the library's Preact, while the app's Preact renders the component.
export const signalsSource = `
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

export const signalsResult = [6, 14];

// This release declares the peer range preact@10.x, which cannot move to Preact 11 if a provider
// builds it again.
export const signalsVersion = "1.3.2";

export const reactSource = `
  import { createElement, useMemo, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App({ increment }) {
    const [count] = useState(4);
    const total = useMemo(() => count + increment, [count, increment]);
    return createElement("output", { "data-total": total }, "total");
  }
  globalThis.smokeResult = renderToString(createElement(App, { increment: 3 }));
`;

export const reactResult = '<output data-total="7">total</output>';

// A ref subscribes the active effect of its own reactivity copy; Vue's watcher runs in Vue's copy.
export const vueVersions = {
  vue: "3.5.13",
  "@vue/reactivity": "3.5.13",
  "@vue/runtime-core": "3.5.13",
  "@vue/runtime-dom": "3.5.13",
  "@vue/shared": "3.5.13",
};

export const vueSource = `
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

export const vueResult = [6, 14];

// A module of `name` at a version that matches `version`, in every provider's URL shape, but
// not a module of a scoped package such as @emotion/react.
export function packageAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@${version}(?:[/?]|$)`, "u");
}

// A module of `name` at any other version, or at a tag or a range.
export function packageNotAt(name, version) {
  return new RegExp(`(?<!/@[\\w.-]+)/${name}@(?!${version}(?:[/?]|$))`, "u");
}

// The request that asks a CDN what any tag or range means: the `package.json` of a package
// whose version is not exact. The `package.json` of an exact version does not match, and
// neither does the `package.json` of a directory inside a package.
export const tagOrRangeRequest = /@(?!\d+\.\d+\.\d+(?:[-+][\w.+-]+)?\/)[^/@]+\/package\.json$/u;

// The module that holds React's hook dispatcher. esm.sh keeps it in a build file, jsDelivr in
// the package's `+esm` build, and esm.unpkg.com in the package root URL. The published files
// keep it in the production file of `cjs/`, which esm.sh serves with `?raw`.
export const reactPublishedCore =
  /(?<!\/@[\w.-]+)\/react@[^/]+\/cjs\/react\.production(?:\.min)?\.js(?:\?raw(?:=true)?)?$/u;

// A hook render with the version of the React that the app imports.
export const reactVersionSource = `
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
export const react18 = "18\\.3\\.1";

export const esmShBuildRequest = /^https:\/\/esm\.sh\/(?!.*(?:[?&]raw=true|\/package\.json)$)/u;

// esbuild leaves Node built-ins external, but a Node ESM bundle has no global require.
// The plain ESM cases record that esbuild limitation; these controls show the documented fix.
export const nodeEsmCreateRequireBanner = {
  banner: {
    js: `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);`,
  },
};

// The three reports of a package that the bundle holds twice: as two versions, in two modes,
// and from two builds. A case that asserts one copy of a package forbids each of them.
export const duplicateReports = [
  /^Two (?:versions|modes|builds) of one package are in the bundle/u,
];
