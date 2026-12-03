// Cases for builds from esm.unpkg.com, which the plugin requests with
// `cdn: "unpkg", mode: "cdn-build"`, and with `build: { target, deps, external, dev, conditions }`.
//
// What the provider did on 2026-12-03:
// - A build is one file. It imports each dependency by an absolute URL with an exact version,
//   such as https://esm.unpkg.com/preact@10.26.9. It resolves a dependency range when it builds.
// - A request with a tag or range redirects (302) to the exact version.
// - A request redirects (301) to its canonical query: without `target=es2022`, which is the
//   default, and with the values of `conditions` and `external` sorted.
// - A build made for a request with options repeats the query in the URLs it imports. With
//   `external` it imports the bare specifier.
// - The provider's cache does not distinguish the queries `target`, `deps`, `alias`, `dev`,
//   `conditions`, and `external`. A path returns the build of the first request for that path,
//   whatever options a later request has.
//
// The entry paths of the pinned versions below held a build without options when these cases
// were written, so the case of an option on those paths shows the cached build. Run the whole
// group: the cases without options come first and request those paths without a query. A case
// named `built-with-option` imports a published file whose first request had the option.
const esmUnpkg = "https://esm.unpkg.com";
const provider = "unpkg-esm";

// The provider key already selects `cdn: "unpkg", mode: "cdn-build"`.
function buildSettings(build) {
  return { build };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Matches the request for a package entry or subpath with exactly this query.
function requestFor(path, query = "") {
  return new RegExp(`^${escapeRegExp(`${esmUnpkg}/${path}${query}`)}$`, "u");
}

// Matches a file of a pinned package at another exact version. An unscoped name such as `react`
// must not match the scoped package `@emotion/react`.
function otherVersionsOf(versions) {
  return Object.entries(versions).map(([name, version]) => {
    const notScoped = name.startsWith("@") ? "" : "(?<!/@[\\w.-]+)";
    const notPinned = `(?!${escapeRegExp(version)}(?:[/?]|$))`;
    return new RegExp(`${notScoped}/${escapeRegExp(name)}@${notPinned}\\d+\\.\\d+\\.\\d+`, "u");
  });
}

// Each pattern matches the package root module, which holds the package's state, with any
// version, tag, or range and with any query.
const preactCore = /(?<!\/@[\w.-]+)\/preact@[^/?]+(?:\?.*)?$/u;
const reactCore = /(?<!\/@[\w.-]+)\/react@[^/?]+(?:\?.*)?$/u;
const vueReactivityCore = /\/@vue\/reactivity@[^/?]+(?:\?.*)?$/u;

// The VM has no `self`, and it forbids the `Function("return this")()` fallback.
const selfBanner = "globalThis.self = globalThis;";
// The provider's substitutes for Node builtins read `navigator` while they load.
const navigatorBanner = 'globalThis.navigator = { language: "en-US", userAgent: "probe" };';
// The VM has no abort API. These probes never abort, so an inert one is enough.
const abortBanner =
  "globalThis.AbortSignal = class {}; globalThis.AbortController = class { signal = { aborted: false, addEventListener() {}, removeEventListener() {} }; abort() {} };";

// Hooks read the component that their own Preact core is rendering; a second core leaves it unset.
const preactVersion = "10.26.9";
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
// The error of a hook that runs in a Preact core other than the one that renders.
const secondPreactCore = /Cannot read properties of undefined \(reading '__H'\)/u;

function preactUrlSource(version, query = "") {
  return preactSource
    .replace('from "preact"', `from "${esmUnpkg}/preact@${version}${query}"`)
    .replace('from "preact/hooks"', `from "${esmUnpkg}/preact@${version}/hooks${query}"`);
}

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
// This release declares the peer range preact@10.x.
const signalsVersion = "1.3.2";
// The provider's build of that release imports /preact@10.29.8 and /preact@10.29.8/hooks.
const signalsBuiltPreact = "10.29.8";

// React hooks read a dispatcher that the renderer sets on its own React copy.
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
const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };
// The provider resolves react-dom's peer range to the newest React when it builds, so its build
// of react-dom@19.1.0/server imports /react@19.3.1.
const reactBuiltVersion = "19.3.1";
// React 18.3.1 is the last release of its line, so the peer range of react-dom@18.3.1 can only
// resolve to it.
const react18Versions = { react: "18.3.1", "react-dom": "18.3.1" };
// react-dom 19 refuses to load beside another React version.
const reactVersionMismatch = /Minified React error #527/u;
// The error of a hook that runs in a React copy other than the one that renders.
const secondReactCopy = /Cannot read properties of null \(reading 'useState'\)/u;
// The cached build of /react@18.3.1 is the production build, also for a request with `?dev=`.
const productionBuildForDevelopmentRequest = /\+ +development: false/u;

function reactUrlSource(reactVersion, reactDomVersion, query = "") {
  return reactSource
    .replace('from "react"', `from "${esmUnpkg}/react@${reactVersion}${query}"`)
    .replace(
      'from "react-dom/server"',
      `from "${esmUnpkg}/react-dom@${reactDomVersion}/server${query}"`,
    );
}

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

/** Stateful packages that an app and a library must load as one shared instance. */
const identityCases = [
  {
    id: "unpkg-esm-identity-preact",
    provider,
    versions: { preact: preactVersion },
    source: preactSource,
    expected: preactResult,
    requiredRequests: [requestFor("preact@10.26.9"), requestFor("preact@10.26.9/hooks")],
    uniqueInputs: [preactCore],
  },

  // The provider's build of react-dom@19.1.0/server imports /react@19.3.1.
  {
    id: "unpkg-esm-identity-react",
    provider,
    versions: reactVersions,
    source: reactSource,
    expected: reactResult,
    uniqueInputs: [reactCore],
    excludedInputs: otherVersionsOf(reactVersions),
  },
  // The URLs that the build names: one React, but not the version that react-dom 19.1.0 accepts.
  // Only a pin that reaches the build's import can give this renderer its own React version.
  {
    id: "unpkg-esm-identity-react-built-urls",
    provider,
    source: reactUrlSource(reactBuiltVersion, "19.1.0"),
    expected: reactResult,
    uniqueInputs: [reactCore],
    providerLimitation: reactVersionMismatch,
  },
  // A version pair that the provider's builds keep together without a pin.
  {
    id: "unpkg-esm-identity-react-18",
    provider,
    versions: react18Versions,
    source: reactSource,
    expected: reactResult,
    uniqueInputs: [reactCore],
    excludedInputs: otherVersionsOf(react18Versions),
  },
  {
    id: "unpkg-esm-identity-react-18-canonical-url",
    provider,
    source: reactUrlSource("18.3.1", "18.3.1"),
    expected: reactResult,
    uniqueInputs: [reactCore],
  },

  // The cached build of /@vue/reactivity@3.5.13 came from a request with `?conditions=module`.
  // It imports /@vue/shared@3.5.13?conditions=module, and the other builds import
  // /@vue/shared@3.5.13, so the bundle holds that stateless package twice.
  {
    id: "unpkg-esm-identity-vue",
    provider,
    versions: vueVersions,
    source: vueSource,
    expected: vueResult,
    uniqueInputs: [vueReactivityCore],
    excludedInputs: otherVersionsOf(vueVersions),
  },

  // A library with a Preact peer dependency, rendered by the app's own Preact import.
  {
    id: "unpkg-esm-identity-signals",
    provider,
    versions: { "@preact/signals": signalsVersion, preact: preactVersion },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [preactCore],
    excludedInputs: otherVersionsOf({ preact: preactVersion }),
  },
  {
    id: "unpkg-esm-identity-signals-canonical-url",
    provider,
    source: signalsSource
      .replace('from "preact"', `from "${esmUnpkg}/preact@${signalsBuiltPreact}"`)
      .replace('from "@preact/signals"', `from "${esmUnpkg}/@preact/signals@${signalsVersion}"`),
    expected: signalsResult,
    uniqueInputs: [preactCore],
  },
  // The app pins the version that the provider's build already imports.
  {
    id: "unpkg-esm-identity-signals-built-versions-control",
    provider,
    versions: { "@preact/signals": signalsVersion, preact: signalsBuiltPreact },
    source: signalsSource,
    expected: signalsResult,
    uniqueInputs: [preactCore],
  },

  // A tag: the request redirects to the newest Preact, and the hooks build imports that version.
  {
    id: "unpkg-esm-identity-preact-latest",
    provider,
    source: preactSource,
    expected: preactResult,
    uniqueInputs: [preactCore],
  },
  {
    id: "unpkg-esm-identity-preact-latest-canonical-url",
    provider,
    // /preact@latest redirected to this version on 2026-12-03.
    source: preactUrlSource("11.2.0"),
    expected: preactResult,
    uniqueInputs: [preactCore],
  },
  // A range pin: the request redirects to /preact@10.26.10.
  {
    id: "unpkg-esm-identity-preact-range",
    provider,
    versions: { preact: "~10.26.0" },
    source: preactSource,
    expected: preactResult,
    uniqueInputs: [preactCore],
  },
  {
    id: "unpkg-esm-identity-preact-range-canonical-url",
    provider,
    source: preactUrlSource("10.26.10"),
    expected: preactResult,
    uniqueInputs: [preactCore],
  },
];

const peerLibraries = {
  zustand: {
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
  // ESM that imports a CommonJS subpath (`use-sync-external-store/shim/index.js`) and an ESM
  // subpath (`dequal/lite`).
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
  // An entry that only re-exports `jotai/vanilla` and `jotai/react`.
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

/** Hook libraries whose React peer range the provider resolves to the newest React. */
const peerCases = Object.entries(peerLibraries).flatMap(([name, library]) => [
  {
    id: `unpkg-esm-peer-${name}`,
    provider,
    ...library,
    versions: { ...reactVersions, ...library.versions },
    uniqueInputs: [reactCore],
    excludedInputs: otherVersionsOf(reactVersions),
  },
  // The app pins the React version that the provider's builds already import. The build of
  // react-dom@19.3.1/server imports /react-dom@19.3.1, whose cached build has a bare `react`
  // import; the pin resolves that import to the same module.
  {
    id: `unpkg-esm-peer-${name}-built-versions-control`,
    provider,
    ...library,
    versions: { react: reactBuiltVersion, "react-dom": reactBuiltVersion, ...library.versions },
    uniqueInputs: [reactCore],
  },
]);

const zlibSubstituteWithoutConstants =
  /Cannot read properties of undefined \(reading 'Z_SYNC_FLUSH'\)/u;

const dayjsSource = `
  import dayjs from "dayjs";
  import customParseFormat from "dayjs/plugin/customParseFormat";
  import utc from "dayjs/plugin/utc";
  dayjs.extend(utc);
  dayjs.extend(customParseFormat);
  const day = dayjs.utc("29/02/2024 23:30", "DD/MM/YYYY HH:mm");
  globalThis.smokeResult = {
    next: day.add(1, "hour").format("YYYY-MM-DD HH:mm"),
    iso: day.toISOString(),
    weekday: day.format("dddd"),
    strict: dayjs("31/02/2024", "DD/MM/YYYY", true).isValid(),
  };
`;

const libraries = {
  zod: {
    versions: { zod: "3.24.2" },
    source: `
      import { z } from "zod";
      const schema = z.object({ count: z.coerce.number().int().positive() });
      globalThis.smokeResult = [
        schema.parse({ count: "42" }).count,
        schema.safeParse({ count: "-2" }).success,
      ];
    `,
    expected: [42, false],
  },

  // `node` and `browser` export conditions; the Node build needs `node:crypto`.
  uuid: {
    versions: { uuid: "11.1.0" },
    source: `
      import { NIL, parse, stringify, v3, v5, validate, version } from "uuid";
      const id = v5("hello.example.com", v5.DNS);
      globalThis.smokeResult = {
        v5: id,
        v3: v3("hello.example.com", v3.DNS),
        version: version(id),
        valid: [validate(id), validate("not-a-uuid")],
        roundTrip: stringify(parse(id)) === id,
        nil: NIL,
      };
    `,
    expected: {
      v5: "fdda765f-fc57-5604-a269-52a7df8164ec",
      v3: "9125a8dc-52ee-365b-a5aa-81b0b3681cf6",
      version: 5,
      valid: [true, false],
      roundTrip: true,
      nil: "00000000-0000-0000-0000-000000000000",
    },
    externalImports: [],
  },

  // ESM only, with a `browser` export condition; the default entry needs `node:crypto`.
  nanoid: {
    versions: { nanoid: "5.1.5" },
    source: `
      import { customRandom, urlAlphabet } from "nanoid";
      import { customAlphabet } from "nanoid/non-secure";
      // With the bytes 0 to 9 the generator reads 9, 8, 5, 4, 3 as the letters b, a, f, e, d.
      const counting = (size) => Uint8Array.from({ length: size }, (unused, index) => index);
      globalThis.smokeResult = {
        id: customRandom("abcdef", 5, counting)(),
        alphabet: urlAlphabet.length,
        nonSecure: /^[xy]{12}$/u.test(customAlphabet("xy", 12)()),
      };
    `,
    expected: { id: "bafed", alphabet: 64, nonSecure: true },
    requiredRequests: [requestFor("nanoid@5.1.5"), requestFor("nanoid@5.1.5/non-secure")],
    externalImports: [],
  },

  // Two functions from a barrel entry of about three hundred files; the provider serves one file.
  "date-fns": {
    versions: { "date-fns": "4.1.0" },
    source: `
      import { addDays, format } from "date-fns";
      globalThis.smokeResult = format(addDays(new Date(2024, 1, 27), 3), "EEEE, d MMMM yyyy");
    `,
    expected: "Friday, 1 March 2024",
  },

  // One function of a package with no `exports`, imported without its extension.
  "lodash-es": {
    versions: { "lodash-es": "4.17.21" },
    buildOptions: { banner: { js: selfBanner } },
    source: `
      import merge from "lodash-es/merge";
      const defaults = { list: [{ b: 2 }, { d: 4 }], nested: { y: 1 } };
      globalThis.smokeResult = merge(defaults, { list: [{ c: 3 }, { e: 5 }], nested: { z: 2 } });
    `,
    expected: {
      list: [
        { b: 2, c: 3 },
        { d: 4, e: 5 },
      ],
      nested: { y: 1, z: 2 },
    },
    requiredRequests: [requestFor("lodash-es@4.17.21/merge")],
  },

  // Two entry points that the provider builds separately, plus a helper dependency.
  rxjs: {
    versions: { rxjs: "7.8.2", tslib: "2.8.1" },
    source: `
      import { Observable, Subject, of } from "rxjs";
      import { filter, map, scan, toArray } from "rxjs/operators";
      let totals;
      of(1, 2, 3, 4, 5)
        .pipe(
          filter((value) => value % 2 === 1),
          map((value) => value * 10),
          scan((sum, value) => sum + value, 0),
          toArray(),
        )
        .subscribe((values) => {
          totals = values;
        });
      const subject = new Subject();
      const seen = [];
      const increased = subject.pipe(map((value) => value + 1));
      increased.subscribe((value) => seen.push(value));
      subject.next(1);
      subject.next(2);
      globalThis.smokeResult = { totals, seen, sameClass: increased instanceof Observable };
    `,
    expected: { totals: [10, 40, 90], seen: [2, 3], sameClass: true },
  },

  // A UMD `main` with no other entry field, and plugin subpaths without an extension.
  dayjs: {
    versions: { dayjs: "1.11.13" },
    source: dayjsSource,
    expected: {
      next: "2024-03-01 00:30",
      iso: "2024-02-29T23:30:00.000Z",
      weekday: "Thursday",
      strict: false,
    },
    requiredRequests: [
      requestFor("dayjs@1.11.13/plugin/utc"),
      requestFor("dayjs@1.11.13/plugin/customParseFormat"),
    ],
    uniqueInputs: [/\/dayjs@[^/?]+$/u],
  },

  // `exports` names an ESM file and `browser` names a UMD file.
  marked: {
    versions: { marked: "15.0.7" },
    source: `
      import { lexer, marked } from "marked";
      globalThis.smokeResult = {
        html: marked.parse("# Hi *there*\\n\\n- one\\n- \`two\`\\n"),
        tokens: lexer("> quote").map((token) => token.type),
      };
    `,
    expected: {
      html: "<h1>Hi <em>there</em></h1>\n<ul>\n<li>one</li>\n<li><code>two</code></li>\n</ul>\n",
      tokens: ["blockquote"],
    },
  },

  // The `browser` object of the package replaces its Node adapter with an empty module. The
  // provider's build ignores that object and keeps the Node adapter, which reads
  // `zlib.constants` while it loads. The provider's substitute for `zlib` has no `constants`.
  axios: {
    versions: { axios: "1.8.4" },
    buildOptions: { banner: { js: `${selfBanner} ${navigatorBanner} ${abortBanner}` } },
    source: `
      import axios from "axios";
      const client = axios.create({
        baseURL: "https://example.test/api",
        adapter: async (config) => ({
          data: {
            url: axios.getUri(config),
            method: config.method,
            token: config.headers.get("X-Token"),
          },
          status: 200,
          statusText: "OK",
          headers: {},
          config,
          request: {},
        }),
      });
      client.interceptors.request.use((config) => {
        config.headers.set("X-Token", "probe");
        return config;
      });
      globalThis.smokeResult = (async () => {
        const response = await client.get("/items", { params: { q: "a b", ids: [1, 2] } });
        let httpAdapter;
        try {
          axios.getAdapter("http");
        } catch (error) {
          httpAdapter = error.code;
        }
        return { ...response.data, status: response.status, httpAdapter };
      })();
    `,
    expected: {
      url: "https://example.test/api/items?q=a+b&ids[]=1&ids[]=2",
      method: "get",
      token: "probe",
      status: 200,
      httpAdapter: "ERR_NOT_SUPPORT",
    },
    providerLimitation: zlibSubstituteWithoutConstants,
  },

  // The `browser` field is a string that names the browser entry.
  debug: {
    versions: { debug: "4.4.0", ms: "2.1.3" },
    source: `
      import debug from "debug";
      globalThis.smokeResult = {
        namespace: debug("probe:dummy").namespace,
        hasBrowserFormatter: typeof debug.formatters.j === "function",
      };
    `,
    expected: { namespace: "probe:dummy", hasBrowserFormatter: true },
    excludedInputs: otherVersionsOf({ ms: "2.1.3" }),
  },

  // CommonJS with an `exports` map that has only a `default` condition, and a subpath.
  classnames: {
    versions: { classnames: "2.5.1" },
    source: `
      import classNames from "classnames";
      import dedupe from "classnames/dedupe";
      globalThis.smokeResult = {
        joined: classNames("a", { b: true, c: false }, ["d", { e: 1 }], null, 0),
        deduped: dedupe("a", "b", { a: false }),
      };
    `,
    expected: { joined: "a b d e", deduped: "b" },
  },

  // A UMD file consumed by `import`; it holds a `require()` whose argument is computed.
  moment: {
    versions: { moment: "2.30.1" },
    source: `
      import moment from "moment";
      const day = moment.utc("2024-02-29T12:00:00Z");
      globalThis.smokeResult = {
        nextMonth: day.clone().add(1, "month").format("YYYY-MM-DD"),
        text: day.format("dddd, MMMM Do YYYY"),
        humanized: moment.duration(90, "minutes").humanize(),
        strict: moment("2024-02-30", "YYYY-MM-DD", true).isValid(),
      };
    `,
    expected: {
      nextMonth: "2024-03-29",
      text: "Thursday, February 29th 2024",
      humanized: "2 hours",
      strict: false,
    },
  },

  // CommonJS that calls `require("buffer")`. The provider's build imports its substitute for
  // the Node builtin, https://esm.unpkg.com/@jspm/core@2.1.0/nodelibs/buffer.
  "safe-buffer": {
    versions: { "safe-buffer": "5.2.1" },
    source: `
      import { Buffer } from "safe-buffer";
      const text = Buffer.from("héllo wörld", "utf8");
      globalThis.smokeResult = {
        hex: text.toString("hex"),
        length: text.length,
        base64: Buffer.from([1, 2, 3, 250]).toString("base64"),
        isBuffer: Buffer.isBuffer(text),
      };
    `,
    expected: {
      hex: "68c3a96c6c6f2077c3b6726c64",
      length: 13,
      base64: "AQID+g==",
      isBuffer: true,
    },
    inputs: [/\/@jspm\/core@2\.1\.0\/nodelibs\/buffer$/u],
    externalImports: [],
  },
};

/** Libraries of different publishing shapes, each as one or two provider builds. */
const libraryCases = [
  ...Object.entries(libraries).map(([name, library]) => ({
    id: `unpkg-esm-library-${name}`,
    provider,
    ...library,
    excludedInputs: [...otherVersionsOf(library.versions), ...(library.excludedInputs ?? [])],
  })),
  {
    id: "unpkg-esm-library-axios-provider-url",
    provider,
    buildOptions: libraries.axios.buildOptions,
    source: libraries.axios.source.replace('"axios"', `"${esmUnpkg}/axios@1.8.4"`),
    expected: libraries.axios.expected,
    providerLimitation: zlibSubstituteWithoutConstants,
  },
];

/** Subpaths of scoped packages and a wildcard subpath export. */
const subpathCases = [
  {
    id: "unpkg-esm-subpath-query-core",
    provider,
    versions: { "@tanstack/query-core": "5.74.4" },
    // Each fetch creates an `AbortController`.
    buildOptions: { banner: { js: abortBanner } },
    source: `
      import { QueryClient, hashKey } from "@tanstack/query-core";
      globalThis.smokeResult = (async () => {
        const client = new QueryClient();
        let calls = 0;
        const queryFn = async () => {
          calls += 1;
          return { total: 42 };
        };
        const first = await client.fetchQuery({
          queryKey: ["probe", { b: 2, a: 1 }],
          queryFn,
          staleTime: 60_000,
        });
        // The same key with its properties in another order must hit the cache.
        const second = await client.fetchQuery({
          queryKey: ["probe", { a: 1, b: 2 }],
          queryFn,
          staleTime: 60_000,
        });
        return {
          first,
          second,
          calls,
          hash: hashKey(["probe", { b: 2, a: 1 }]),
          status: client.getQueryState(["probe", { a: 1, b: 2 }]).status,
        };
      })();
    `,
    expected: {
      first: { total: 42 },
      second: { total: 42 },
      calls: 1,
      hash: '["probe",{"a":1,"b":2}]',
      status: "success",
    },
    requiredRequests: [requestFor("@tanstack/query-core@5.74.4")],
  },
  // `./lib/languages/*` is a wildcard export with `require` and `import` conditions.
  {
    id: "unpkg-esm-subpath-highlight-wildcard",
    provider,
    versions: { "highlight.js": "11.11.1" },
    source: `
      import hljs from "highlight.js/lib/core";
      import json from "highlight.js/lib/languages/json";
      hljs.registerLanguage("json", json);
      globalThis.smokeResult = {
        languages: hljs.listLanguages(),
        html: hljs.highlight('{"a": [1, true]}', { language: "json" }).value,
      };
    `,
    expected: {
      languages: ["json"],
      html: '<span class="hljs-punctuation">{</span><span class="hljs-attr">&quot;a&quot;</span><span class="hljs-punctuation">:</span> <span class="hljs-punctuation">[</span><span class="hljs-number">1</span><span class="hljs-punctuation">,</span> <span class="hljs-literal"><span class="hljs-keyword">true</span></span><span class="hljs-punctuation">]</span><span class="hljs-punctuation">}</span>',
    },
    requiredRequests: [
      requestFor("highlight.js@11.11.1/lib/core"),
      requestFor("highlight.js@11.11.1/lib/languages/json"),
    ],
  },
  // A scoped package with a dependency that the provider resolves from a range.
  {
    id: "unpkg-esm-subpath-vue-reactivity",
    provider,
    versions: { "@vue/reactivity": "3.5.13", "@vue/shared": "3.5.13" },
    source: `
      import { computed, effect, ref } from "@vue/reactivity";
      const count = ref(3);
      const doubled = computed(() => count.value * 2);
      const observed = [];
      effect(() => observed.push(doubled.value));
      count.value = 7;
      globalThis.smokeResult = observed;
    `,
    expected: [6, 14],
    uniqueInputs: [vueReactivityCore],
  },
];

// React freezes each element in its development build only.
const reactDevelopmentSource = `
  import { createElement, useState } from "react";
  import { renderToString } from "react-dom/server";
  function App() {
    const [label] = useState("probe");
    return createElement("b", null, label);
  }
  globalThis.smokeResult = {
    html: renderToString(createElement(App)),
    development: Object.isFrozen(createElement("b")),
  };
`;
const reactDevelopmentResult = { html: "<b>probe</b>", development: true };

// A published file of a hook library and one of the renderer. Both import only React.
const externalStoreFile = "cjs/use-sync-external-store-shim.production.js";
const externalStoreRenderSource = `
  import { createElement } from "react";
  import { renderToString } from "react-dom/server.browser.js";
  import { useSyncExternalStore } from "use-sync-external-store/${externalStoreFile}";
  const store = { subscribe: () => () => {}, read: () => "stored" };
  function Probe() {
    return createElement("b", null, useSyncExternalStore(store.subscribe, store.read, store.read));
  }
  globalThis.smokeResult = renderToString(createElement(Probe));
`;
const externalStoreSource = `
  import { useState } from "react";
  import { useSyncExternalStore } from "use-sync-external-store/${externalStoreFile}";
  globalThis.smokeResult = [typeof useState, typeof useSyncExternalStore];
`;

const safeBufferFileSource = `
  import { Buffer } from "safe-buffer/index.js";
  globalThis.smokeResult = Buffer.from([1, 2, 3, 250]).toString("base64");
`;

// The devtools file calls this hook on the options object of its own Preact core.
const devtoolsSource = `
  import { options } from "preact";
  import { addHookName } from "preact/devtools/dist/devtools.mjs";
  const named = [];
  options.__a = (name) => named.push(name);
  globalThis.smokeResult = [addHookName("value", "label"), named];
`;
const devtoolsResult = ["value", ["label"]];

const dependencyQuery = "?deps=react%4019.1.0";
const nodeBuild = { platform: "node", format: "cjs" };

/** Provider build options. Each case asserts the request URL that carries the option. */
const optionCases = [
  // The provider redirects its default target to the URL without the query, and its builds
  // import that URL. `unpkg-esm-identity-preact` is the same graph without the option.
  {
    id: "unpkg-esm-option-target-es2022",
    provider,
    pluginOptions: buildSettings({ target: "es2022" }),
    versions: { preact: preactVersion },
    source: preactSource,
    expected: preactResult,
    // The URL of the default target has no query, so a request for it may omit the option.
    requiredRequests: [
      /^https:\/\/esm\.unpkg\.com\/preact@10\.26\.9(?:\?target=es2022)?$/u,
      /^https:\/\/esm\.unpkg\.com\/preact@10\.26\.9\/hooks(?:\?target=es2022)?$/u,
    ],
    forbiddenRequests: [/[?&]target=(?!es2022)/u],
    uniqueInputs: [preactCore],
  },

  // The cached build of /preact@10.26.9/hooks has no option, so it imports /preact@10.26.9
  // and not /preact@10.26.9?target=node.
  {
    id: "unpkg-esm-option-target-node",
    provider,
    ...nodeBuild,
    pluginOptions: buildSettings({ target: "node" }),
    versions: { preact: preactVersion },
    source: preactSource,
    expected: preactResult,
    requiredRequests: [
      requestFor("preact@10.26.9", "?target=node"),
      requestFor("preact@10.26.9/hooks", "?target=node"),
    ],
    uniqueInputs: [preactCore],
  },
  // This control shows the provider's own graph: the cached hooks build names the core without
  // a query. Since version 3 the Node platform gives every package the target `node`, and the
  // plugin would request the core with it. The default target is set here, which the provider
  // redirects to the URL without a query, so the core is requested as the build names it.
  {
    id: "unpkg-esm-option-target-node-provider-urls",
    provider,
    ...nodeBuild,
    pluginOptions: buildSettings({ target: "es2022" }),
    source: preactUrlSource(preactVersion, "?target=node"),
    expected: preactResult,
    providerLimitation: secondPreactCore,
  },
  // The first request for this file had the option, so its build imports /preact@10.26.9?target=node.
  {
    id: "unpkg-esm-option-target-node-built-with-option",
    provider,
    ...nodeBuild,
    pluginOptions: buildSettings({ target: "node" }),
    versions: { preact: preactVersion },
    source: preactSource.replace('"preact/hooks"', '"preact/hooks/dist/hooks.mjs"'),
    expected: preactResult,
    requiredRequests: [requestFor("preact@10.26.9/hooks/dist/hooks.mjs", "?target=node")],
    uniqueInputs: [preactCore],
  },
  // A build for Node leaves a Node builtin as a bare import, without the `node:` prefix.
  {
    id: "unpkg-esm-option-target-node-builtin-built-with-option",
    provider,
    ...nodeBuild,
    pluginOptions: buildSettings({ target: "node" }),
    versions: { "safe-buffer": "5.2.0" },
    source: safeBufferFileSource,
    expected: "AQID+g==",
    requiredRequests: [requestFor("safe-buffer@5.2.0/index.js", "?target=node")],
    excludedInputs: [/\/@jspm\/core@/u],
    externalImports: ["buffer"],
  },

  // The cached build of /react-dom@19.1.0/server has no option, so it imports /react@19.3.1.
  {
    id: "unpkg-esm-option-deps",
    provider,
    pluginOptions: buildSettings({ deps: ["react@19.1.0"] }),
    versions: reactVersions,
    source: reactSource,
    expected: reactResult,
    requiredRequests: [
      requestFor("react@19.1.0", dependencyQuery),
      requestFor("react-dom@19.1.0/server", dependencyQuery),
    ],
    uniqueInputs: [reactCore],
    excludedInputs: otherVersionsOf(reactVersions),
  },
  {
    id: "unpkg-esm-option-deps-provider-urls",
    provider,
    source: reactUrlSource("19.1.0", "19.1.0", dependencyQuery),
    expected: reactResult,
    providerLimitation: reactVersionMismatch,
  },
  // Without the option the build of this file would import the newest React. The first request
  // for each of the two files had the option, so both import /react@18.3.1?deps=react%4018.3.1.
  {
    id: "unpkg-esm-option-deps-built-with-option",
    provider,
    pluginOptions: buildSettings({ deps: ["react@18.3.1"] }),
    versions: { ...react18Versions, "use-sync-external-store": "1.4.0" },
    source: externalStoreRenderSource,
    expected: "<b>stored</b>",
    requiredRequests: [
      requestFor(`use-sync-external-store@1.4.0/${externalStoreFile}`, "?deps=react%4018.3.1"),
      requestFor("react-dom@18.3.1/server.browser.js", "?deps=react%4018.3.1"),
    ],
    uniqueInputs: [reactCore],
    excludedInputs: otherVersionsOf(react18Versions),
  },

  // The cached build of /react-dom@19.1.0/server has no option, so it imports React by URL.
  {
    id: "unpkg-esm-option-external",
    provider,
    pluginOptions: buildSettings({ external: ["react"] }),
    buildOptions: { format: "esm", external: ["react"] },
    versions: reactVersions,
    source: reactSource,
    requiredRequests: [requestFor("react-dom@19.1.0/server", "?external=react")],
    excludedInputs: [reactCore],
    externalImports: ["react"],
  },
  // The provider's own URL with the option still loads React by URL, so this control passes
  // while the limitation exists.
  {
    id: "unpkg-esm-option-external-provider-urls",
    provider,
    buildOptions: { format: "esm", external: ["react"] },
    source: reactSource.replace(
      '"react-dom/server"',
      `"${esmUnpkg}/react-dom@19.1.0/server?external=react"`,
    ),
    inputs: [/\/react@19\.3\.1$/u],
    externalImports: ["react"],
  },
  // The first request for this file had the option, so its build has a bare `react` import.
  {
    id: "unpkg-esm-option-external-built-with-option",
    provider,
    pluginOptions: buildSettings({ external: ["react"] }),
    buildOptions: { format: "esm", external: ["react"] },
    versions: { "use-sync-external-store": "1.5.0" },
    source: externalStoreSource,
    requiredRequests: [
      requestFor(`use-sync-external-store@1.5.0/${externalStoreFile}`, "?external=react"),
    ],
    inputs: [/\/use-sync-external-store@1\.5\.0\/cjs\//u],
    excludedInputs: [reactCore],
    externalImports: ["react"],
  },
  // Without esbuild's `external`, the plugin resolves the bare import as it resolves the app's.
  {
    id: "unpkg-esm-option-external-bundled-built-with-option",
    provider,
    pluginOptions: buildSettings({ external: ["react"] }),
    versions: { ...react18Versions, "use-sync-external-store": "1.5.0" },
    source: externalStoreSource,
    expected: ["function", "function"],
    requiredRequests: [requestFor("react@18.3.1", "?external=react")],
    uniqueInputs: [reactCore],
  },

  // The cached builds have no option: React is the production build, and the renderer imports
  // /react@18.3.1 and not /react@18.3.1?dev=.
  {
    id: "unpkg-esm-option-dev",
    provider,
    pluginOptions: buildSettings({ dev: true }),
    versions: react18Versions,
    source: reactDevelopmentSource,
    expected: reactDevelopmentResult,
    requiredRequests: [
      requestFor("react@18.3.1", "?dev="),
      requestFor("react-dom@18.3.1/server", "?dev="),
    ],
    uniqueInputs: [reactCore],
    providerLimitation: productionBuildForDevelopmentRequest,
  },
  {
    id: "unpkg-esm-option-dev-provider-urls",
    provider,
    source: reactDevelopmentSource
      .replace('from "react"', `from "${esmUnpkg}/react@18.3.1?dev="`)
      .replace('from "react-dom/server"', `from "${esmUnpkg}/react-dom@18.3.1/server?dev="`),
    expected: reactDevelopmentResult,
    providerLimitation: secondReactCopy,
  },
  // The first request for this file had the option, so it is React's development build.
  {
    id: "unpkg-esm-option-dev-built-with-option",
    provider,
    pluginOptions: buildSettings({ dev: true }),
    versions: { react: "19.1.0" },
    source: `
      import { createElement } from "react/index.js";
      globalThis.smokeResult = Object.isFrozen(createElement("b"));
    `,
    expected: true,
    requiredRequests: [requestFor("react@19.1.0/index.js", "?dev=")],
  },

  // The cached build of /preact@10.26.9/hooks has no option, so it imports /preact@10.26.9
  // and not /preact@10.26.9?conditions=browser.
  {
    id: "unpkg-esm-option-conditions-browser",
    provider,
    pluginOptions: buildSettings({ conditions: ["browser"] }),
    versions: { preact: preactVersion },
    source: preactSource,
    expected: preactResult,
    requiredRequests: [
      requestFor("preact@10.26.9", "?conditions=browser"),
      requestFor("preact@10.26.9/hooks", "?conditions=browser"),
    ],
    uniqueInputs: [preactCore],
  },
  {
    id: "unpkg-esm-option-conditions-browser-provider-urls",
    provider,
    source: preactUrlSource(preactVersion, "?conditions=browser"),
    expected: preactResult,
    providerLimitation: secondPreactCore,
  },
  // The first request for this file had the option, so its build imports
  // /preact@10.26.9?conditions=browser.
  {
    id: "unpkg-esm-option-conditions-browser-built-with-option",
    provider,
    pluginOptions: buildSettings({ conditions: ["browser"] }),
    versions: { preact: preactVersion },
    source: devtoolsSource,
    expected: devtoolsResult,
    requiredRequests: [
      requestFor("preact@10.26.9/devtools/dist/devtools.mjs", "?conditions=browser"),
    ],
    uniqueInputs: [preactCore],
  },
  // The provider redirects a list of conditions to the sorted list, and the build of this file
  // imports /preact@10.26.9?conditions=browser%2Cworker.
  {
    id: "unpkg-esm-option-conditions-order-built-with-option",
    provider,
    pluginOptions: buildSettings({ conditions: ["worker", "browser"] }),
    versions: { preact: preactVersion },
    source: devtoolsSource.replace("devtools.mjs", "devtools.module.js"),
    expected: devtoolsResult,
    requiredRequests: [
      requestFor("preact@10.26.9/devtools/dist/devtools.module.js", "?conditions=browser%2Cworker"),
    ],
    uniqueInputs: [preactCore],
  },
];

/** Covers esm.unpkg.com builds: shared instances, version pins, build options, and library shapes. */
export const unpkgEsmCases = [
  ...identityCases,
  ...peerCases,
  ...libraryCases,
  ...subpathCases,
  ...optionCases,
];
