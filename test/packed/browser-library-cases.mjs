// Each library runs once per provider mode, with the same probe and the same expected value.
// `versions` pins every package of the graph, so each case also checks that no bundled file
// comes from another version of a pinned package.
const providerKeys = ["esm", "jsdelivr-esm", "jsdelivr-raw", "unpkg-raw"];
const rawProviderKeys = ["jsdelivr-raw", "unpkg-raw"];

// The VM has no `self`. Libraries that look for the global object fall back to
// `Function("return this")()`, which the VM forbids, so these cases define `self` as a
// browser does.
const selfBanner = "globalThis.self = globalThis;";
// The VM has no abort API either. These probes never abort, so an inert one is enough.
const abortBanner =
  "globalThis.AbortSignal = class {}; globalThis.AbortController = class { signal = { aborted: false, addEventListener() {}, removeEventListener() {} }; abort() {} };";

// esm.sh adds its Node `buffer` substitute to builds that mention `Buffer`. The substitute reads
// these browser globals while it loads; the probes never call them.
const esmBufferBanner =
  "globalThis.btoa = globalThis.atob = (text) => text; globalThis.Blob = class {};";

const reactVersions = { react: "19.1.0", "react-dom": "19.1.0", scheduler: "0.26.0" };
// The module that holds React's hook dispatcher, in each provider's URL shape, but not a file
// of a scoped package such as @emotion/react. A hook library works only if it reads the
// dispatcher from the copy that the renderer sets.
const reactCore =
  /(?<!\/@[\w.-]+)\/react@[^/]+\/(?:\+esm|(?:[\w-]+\/)+react\.mjs|cjs\/react\.production\.js)$/u;
const reactPeer = { uniqueInputs: [reactCore], esmDeps: ["react@19.1.0"] };
// jsDelivr built four of these libraries when React 19.0.0 was the newest release.
const reactBuiltByJsdelivr = { react: "19.0.0", "react-dom": "19.0.0" };
// The module that holds lit-html's template cache and its version registration.
const litHtmlCore = /\/lit-html@[^/]+\/(?:\+esm|(?:[\w-]+\/)*lit-html\.m?js)$/u;

const libraries = {
  // Conditional exports: `browser` selects the reactive client build, `node` the static server one.
  "solid-js": {
    versions: { "solid-js": "1.9.5" },
    source: `
      import { createEffect, createMemo, createRoot, createSignal } from "solid-js";
      import { createStore } from "solid-js/store";
      import { isServer } from "solid-js/web";
      const observed = [];
      const [state, setState] = createStore({ step: 1 });
      let setCount;
      createRoot(() => {
        const [count, updateCount] = createSignal(2);
        setCount = updateCount;
        // The memo tracks the store only if the store uses the same reactive core as the app.
        const scaled = createMemo(() => count() * state.step);
        createEffect(() => observed.push(scaled()));
      });
      setCount(5);
      setState("step", 3);
      globalThis.smokeResult = { observed, server: isServer };
    `,
    expected: { observed: [2, 5, 15], server: false },
    raw: {
      // Only the constant `isServer` is used from the web entry, so it adds no bytes to the output.
      requiredRequests: [/\/solid-js@1\.9\.5\/web\/dist\/web\.js$/u],
      inputs: [/\/solid-js@1\.9\.5\/store\/dist\/store\.js$/u],
      uniqueInputs: [/\/solid-js@1\.9\.5\/dist\/[\w.]+$/u],
      excludedInputs: [/\/server\.js$/u, /\/dev\.js$/u],
    },
  },

  // One entry package over three packages that each register once on `globalThis`; two of the
  // three have `browser`, `node`, and `development` export conditions.
  lit: {
    uniqueInputs: [litHtmlCore],
    versions: {
      lit: "3.2.1",
      "lit-html": "3.2.1",
      "lit-element": "4.1.1",
      "@lit/reactive-element": "2.0.4",
      "@lit-labs/ssr-dom-shim": "1.3.0",
    },
    // The browser builds read the first two globals while they load, and the third to tell a
    // constructed style sheet from a `css` result.
    buildOptions: {
      banner: {
        js: "globalThis.document = { createTreeWalker: () => ({}) }; globalThis.HTMLElement = class {}; globalThis.CSSStyleSheet = class {};",
      },
    },
    source: `
      import { LitElement, css, html, isServer, unsafeCSS } from "lit";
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
        server: isServer,
        loaded: [
          globalThis.litHtmlVersions,
          globalThis.reactiveElementVersions,
          globalThis.litElementVersions,
        ],
      };
    `,
    expected: {
      attributes: ["count", "aria-label"],
      css: ":host { color: red; }",
      strings: ["<b class=", ">", "</b>"],
      values: ["x", 1],
      sameHtml: true,
      server: false,
      loaded: [["3.2.1"], ["2.0.4"], ["4.1.1"]],
    },
    raw: {
      // Re-export files and inlined constants add no bytes to the output, so check the requests.
      requiredRequests: [/\/lit@3\.2\.1\/index\.js$/u, /\/lit-html@3\.2\.1\/is-server\.js$/u],
      inputs: [/\/lit-element@4\.1\.1\/lit-element\.js$/u],
      uniqueInputs: [litHtmlCore, /\/@lit\/reactive-element@2\.0\.4\/reactive-element\.js$/u],
      excludedInputs: [/\/node\//u, /\/development\//u],
    },
  },

  // Nested `browser`, `module`, and `development` export conditions, `#is-browser` import maps,
  // an `exports` target that is an array, and React as a peer dependency.
  "emotion-react": {
    ...reactPeer,
    jsdelivrBuiltVersions: reactBuiltByJsdelivr,
    versions: {
      ...reactVersions,
      "@emotion/react": "11.14.0",
      "@emotion/babel-plugin": "11.13.5",
      "@emotion/cache": "11.14.0",
      "@emotion/hash": "0.9.2",
      "@emotion/memoize": "0.9.0",
      "@emotion/serialize": "1.3.3",
      "@emotion/sheet": "1.4.0",
      "@emotion/unitless": "0.10.0",
      "@emotion/use-insertion-effect-with-fallbacks": "1.2.0",
      "@emotion/utils": "1.4.2",
      "@emotion/weak-memoize": "0.4.0",
      "@babel/runtime": "7.27.0",
      "hoist-non-react-statics": "3.3.2",
      "react-is": "16.13.1",
      stylis: "4.2.0",
    },
    source: `
      import { ThemeProvider, css, keyframes, useTheme } from "@emotion/react";
      import { createElement } from "react";
      import { renderToString } from "react-dom/server";
      const spin = keyframes\`to { transform: rotate(360deg); }\`;
      const style = css\`color: hotpink; animation: \${spin} 1s;\`;
      function Probe() {
        return createElement("i", null, useTheme().accent);
      }
      // The provider and the hook share a context only if both use the React that renders them.
      const tree = createElement(ThemeProvider, { theme: { accent: "teal" } }, createElement(Probe));
      globalThis.smokeResult = {
        html: renderToString(tree),
        name: style.name,
        styles: style.styles,
        animation: spin.name,
      };
    `,
    expected: {
      html: "<i>teal</i>",
      name: "m5tr78",
      styles: "color: hotpink; animation: animation-1f3lz2p 1s;",
      animation: "animation-1f3lz2p",
    },
    raw: {
      inputs: [/\/@emotion\/react@11\.14\.0\/dist\/emotion-react\.browser\.esm\.js$/u],
      excludedInputs: [/\.development\./u, /\/@emotion\/babel-plugin@/u],
    },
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
    raw: {
      requiredRequests: [/\/uuid@11\.1\.0\/dist\/esm-browser\/index\.js$/u],
      inputs: [/\/uuid@11\.1\.0\/dist\/esm-browser\/sha1\.js$/u],
      excludedInputs: [/\/uuid@11\.1\.0\/dist\/(?:esm|cjs|cjs-browser)\//u],
    },
  },

  // `exports` selects the ESM source, then the `browser` object replaces the Node adapter and
  // platform files inside it.
  axios: {
    versions: {
      axios: "1.8.4",
      "follow-redirects": "1.15.9",
      "form-data": "4.0.2",
      "proxy-from-env": "1.1.0",
    },
    byProvider: { esm: { buildOptions: { banner: { js: esmBufferBanner } } } },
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
    raw: {
      inputs: [
        /\/axios@1\.8\.4\/lib\/helpers\/null\.js$/u,
        /\/axios@1\.8\.4\/lib\/platform\/browser\/index\.js$/u,
      ],
      excludedInputs: [
        /\/axios@1\.8\.4\/lib\/adapters\/http\.js$/u,
        /\/axios@1\.8\.4\/lib\/platform\/node\//u,
        /\/axios@1\.8\.4\/dist\//u,
      ],
    },
  },

  // The `browser` object swaps the `.node.js` transport files for browser files in an ESM graph,
  // and a dependency does the same for its packet encoder.
  "engine-io-client": {
    versions: {
      "engine.io-client": "6.6.3",
      "engine.io-parser": "5.2.3",
      "@socket.io/component-emitter": "3.1.2",
      debug: "4.3.7",
      ms: "2.1.3",
      ws: "8.17.1",
      "xmlhttprequest-ssl": "2.1.2",
    },
    // The browser transport reads `WebSocket` while it loads, so the fake must exist first.
    buildOptions: {
      banner: {
        js: `${selfBanner} globalThis.fakeSockets = []; globalThis.WebSocket = class { sent = []; constructor(url) { this.url = url; globalThis.fakeSockets.push(this); } send(data) { this.sent.push(data); } close() {} };`,
      },
    },
    source: `
      import { Socket, protocol } from "engine.io-client";
      globalThis.smokeResult = (async () => {
        const socket = new Socket("ws://example.test", { transports: ["websocket"] });
        const [fake] = globalThis.fakeSockets;
        fake.onopen();
        fake.onmessage({
          data: '0{"sid":"probe-sid","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}',
        });
        socket.send("hello");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          protocol,
          url: fake.url,
          id: socket.id,
          state: socket.readyState,
          sent: fake.sent,
        };
      })();
    `,
    expected: {
      protocol: 4,
      url: "ws://example.test/engine.io/?EIO=4&transport=websocket",
      id: "probe-sid",
      state: "open",
      sent: ["4hello"],
    },
    raw: {
      inputs: [
        /\/engine\.io-client@6\.6\.3\/build\/esm\/transports\/websocket\.js$/u,
        /\/engine\.io-client@6\.6\.3\/build\/esm\/globals\.js$/u,
        /\/engine\.io-parser@5\.2\.3\/build\/esm\/encodePacket\.browser\.js$/u,
      ],
      excludedInputs: [/\.node\.js$/u, /\/ws@/u, /\/xmlhttprequest-ssl@/u, /\/esm-debug\//u],
    },
  },

  // CommonJS with a `browser` object that maps a file and the bare module `util`, and with
  // dependencies named like Node builtins: `buffer`, `events`, `string_decoder`, and `process/`.
  "readable-stream": {
    versions: {
      "readable-stream": "4.7.0",
      "abort-controller": "3.0.0",
      "event-target-shim": "5.0.1",
      buffer: "6.0.3",
      "base64-js": "1.5.1",
      ieee754: "1.2.1",
      events: "3.3.0",
      process: "0.11.10",
      string_decoder: "1.3.0",
      "safe-buffer": "5.2.1",
    },
    // With `AbortController` present the library does not run its `abort-controller` fallback,
    // whose browser file only re-exports the global.
    buildOptions: { banner: { js: `${selfBanner} ${abortBanner}` } },
    byProvider: {
      esm: {
        buildOptions: { banner: { js: `${selfBanner} ${abortBanner} ${esmBufferBanner}` } },
        // An explicit import of https://esm.sh/readable-stream@4.7.0 fails the same way.
        providerLimitation: /Class constructor \w+ cannot be invoked without 'new'/u,
      },
    },
    source: `
      import { Readable, Transform, pipeline } from "readable-stream";
      globalThis.smokeResult = new Promise((resolve, reject) => {
        const chunks = [];
        const upperCase = new Transform({
          transform(chunk, encoding, callback) {
            callback(null, chunk.toString().toUpperCase());
          },
        });
        upperCase.on("data", (chunk) => chunks.push(chunk.toString()));
        pipeline(Readable.from(["a", "b", "c"]), upperCase, (error) => {
          if (error) reject(error);
          else resolve(chunks.join(""));
        });
      });
    `,
    expected: "ABC",
    raw: {
      inputs: [
        /\/readable-stream@4\.7\.0\/lib\/ours\/browser\.js$/u,
        /\/readable-stream@4\.7\.0\/lib\/ours\/util\.js$/u,
        /\/buffer@6\.0\.3\/index\.js$/u,
        /\/events@3\.3\.0\/events\.js$/u,
        /\/process@0\.11\.10\/browser\.js$/u,
      ],
      excludedInputs: [/\/readable-stream@4\.7\.0\/lib\/ours\/index\.js$/u],
    },
  },

  // An npm package that has the name of a Node builtin, imported by the app for a browser.
  events: {
    versions: { events: "3.3.0" },
    source: `
      import EventEmitter, { once } from "events";
      const emitter = new EventEmitter();
      const seen = [];
      emitter.on("tick", (count) => seen.push(count));
      emitter.once("tick", (count) => seen.push(count * 10));
      emitter.emit("tick", 1);
      emitter.emit("tick", 2);
      globalThis.smokeResult = (async () => {
        const done = once(emitter, "done");
        emitter.emit("done", "finished");
        const [value] = await done;
        return { seen, value, listeners: emitter.listenerCount("tick") };
      })();
    `,
    expected: { seen: [1, 10, 2], value: "finished", listeners: 1 },
    raw: { inputs: [/\/events@3\.3\.0\/events\.js$/u] },
  },

  // The same, with two CommonJS dependencies.
  buffer: {
    versions: { buffer: "6.0.3", "base64-js": "1.5.1", ieee754: "1.2.1" },
    source: `
      import { Buffer } from "buffer";
      const text = Buffer.from("héllo wörld", "utf8");
      const double = Buffer.alloc(8);
      double.writeDoubleBE(1.5);
      globalThis.smokeResult = {
        hex: text.toString("hex"),
        length: text.length,
        base64: Buffer.from([1, 2, 3, 250]).toString("base64"),
        double: double.toString("hex"),
        isBuffer: Buffer.isBuffer(text),
      };
    `,
    expected: {
      hex: "68c3a96c6c6f2077c3b6726c64",
      length: 13,
      base64: "AQID+g==",
      double: "3ff8000000000000",
      isBuffer: true,
    },
    raw: {
      inputs: [
        /\/buffer@6\.0\.3\/index\.js$/u,
        /\/base64-js@1\.5\.1\/index\.js$/u,
        /\/ieee754@1\.2\.1\/index\.js$/u,
      ],
    },
  },

  // ESM only, with an `imports` map whose `#supports-color` has a `node` and a default target.
  chalk: {
    versions: { chalk: "5.4.1" },
    source: `
      import chalk, { Chalk, supportsColor } from "chalk";
      globalThis.smokeResult = {
        level: chalk.level,
        plain: chalk.red("probe"),
        forced: new Chalk({ level: 1 }).red.bold("probe"),
        supportsColor,
      };
    `,
    expected: {
      level: 0,
      plain: "probe",
      forced: "\u001B[31m\u001B[1mprobe\u001B[22m\u001B[39m",
      supportsColor: false,
    },
    raw: {
      inputs: [
        /\/chalk@5\.4\.1\/source\/vendor\/supports-color\/browser\.js$/u,
        /\/chalk@5\.4\.1\/source\/vendor\/ansi-styles\/index\.js$/u,
      ],
      excludedInputs: [/\/chalk@5\.4\.1\/source\/vendor\/supports-color\/index\.js$/u],
    },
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
    raw: {
      inputs: [
        /\/nanoid@5\.1\.5\/index\.browser\.js$/u,
        /\/nanoid@5\.1\.5\/non-secure\/index\.js$/u,
      ],
      excludedInputs: [/\/nanoid@5\.1\.5\/index\.js$/u],
    },
  },

  // One function of a package with no `exports`, imported without its extension; it pulls in
  // about ninety one-function files.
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
    raw: { inputs: [/\/lodash-es@4\.17\.21\/merge\.js$/u, /\/lodash-es@4\.17\.21\/_root\.js$/u] },
  },

  // Two functions from the barrel entry, which names about three hundred files.
  "date-fns": {
    versions: { "date-fns": "4.1.0" },
    source: `
      import { addDays, format } from "date-fns";
      globalThis.smokeResult = format(addDays(new Date(2024, 1, 27), 3), "EEEE, d MMMM yyyy");
    `,
    expected: "Friday, 1 March 2024",
    raw: {
      inputs: [/\/date-fns@4\.1\.0\/addDays\.js$/u, /\/date-fns@4\.1\.0\/locale\/en-US\.js$/u],
      excludedInputs: [/\.cjs$/u],
    },
  },

  // Two entry points over one large internal graph, plus a helper package with a `module`
  // export condition.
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
    raw: {
      inputs: [/\/tslib@2\.8\.1\/tslib\.es6\.mjs$/u],
      uniqueInputs: [/\/rxjs@7\.8\.2\/dist\/\w+\/internal\/Observable\.js$/u],
      excludedInputs: [/\/rxjs@7\.8\.2\/dist\/cjs\//u],
    },
  },

  // Seven ESM source packages whose `exports` is a bare condition map and whose dependency
  // ranges are hyphen ranges such as "2.10.0 - 3".
  "d3-scale": {
    versions: {
      "d3-scale": "4.0.2",
      "d3-array": "3.2.4",
      "d3-color": "3.1.0",
      "d3-format": "3.1.0",
      "d3-interpolate": "3.0.1",
      "d3-time": "3.1.0",
      "d3-time-format": "4.1.0",
      internmap: "2.0.3",
    },
    source: `
      import { scaleBand, scaleLinear } from "d3-scale";
      const linear = scaleLinear().domain([0, 10]).range([0, 100]);
      const band = scaleBand().domain(["a", "b", "c"]).range([0, 90]);
      globalThis.smokeResult = {
        value: linear(2.5),
        inverse: linear.invert(50),
        ticks: linear.ticks(5),
        percent: scaleLinear().domain([0, 1]).tickFormat(5, "%")(0.5),
        band: [band("b"), band.bandwidth()],
        color: scaleLinear().domain([0, 1]).range(["red", "blue"])(0.5),
      };
    `,
    expected: {
      value: 25,
      inverse: 5,
      ticks: [0, 2, 4, 6, 8, 10],
      percent: "50%",
      band: [30, 30],
      color: "rgb(128, 0, 128)",
    },
    raw: {
      requiredRequests: [/\/d3-scale@4\.0\.2\/src\/index\.js$/u],
      inputs: [/\/d3-scale@4\.0\.2\/src\/linear\.js$/u, /\/d3-color@3\.1\.0\/src\/color\.js$/u],
      uniqueInputs: [/\/d3-array@[^/]+\/src\/ticks\.js$/u],
      excludedInputs: [/\/dist\//u],
    },
  },

  // A hook library with React as a peer dependency.
  zustand: {
    ...reactPeer,
    jsdelivrBuiltVersions: reactBuiltByJsdelivr,
    versions: { ...reactVersions, zustand: "5.0.3" },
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
    raw: {
      inputs: [/\/zustand@5\.0\.3\/esm\/react\.mjs$/u],
    },
  },

  // An ESM package with about thirty files and no dependencies.
  "query-core": {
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
    raw: {
      inputs: [/\/@tanstack\/query-core@5\.74\.4\/build\/modern\/queryClient\.js$/u],
      excludedInputs: [/\/build\/legacy\//u, /\.cjs$/u],
    },
  },

  // `import` and `require` export conditions over one ESM file and a CommonJS switch file.
  immer: {
    versions: { immer: "10.1.1" },
    source: `
      import { applyPatches, enablePatches, produceWithPatches } from "immer";
      enablePatches();
      const base = { todos: [{ title: "a", done: false }], meta: { owner: "probe" } };
      const [next, patches] = produceWithPatches(base, (draft) => {
        draft.todos[0].done = true;
        draft.todos.push({ title: "b", done: false });
      });
      globalThis.smokeResult = {
        done: [base.todos[0].done, next.todos[0].done],
        shared: next.meta === base.meta,
        frozen: Object.isFrozen(next),
        patches: patches.map(({ op, path }) => \`\${op} \${path.join("/")}\`).sort(),
        replayed: applyPatches(base, patches).todos.length,
      };
    `,
    expected: {
      done: [false, true],
      shared: true,
      frozen: true,
      patches: ["add todos/1", "replace todos/0/done"],
      replayed: 2,
    },
    raw: {
      inputs: [/\/immer@10\.1\.1\/dist\/immer\.mjs$/u],
      excludedInputs: [/\/immer@10\.1\.1\/dist\/cjs\//u],
    },
  },

  // A React peer dependency, a regular dependency, and self-imports of `valtio/vanilla`.
  valtio: {
    ...reactPeer,
    jsdelivrBuiltVersions: reactBuiltByJsdelivr,
    versions: { ...reactVersions, valtio: "2.1.4", "proxy-compare": "3.0.1" },
    source: `
      import { createElement } from "react";
      import { renderToString } from "react-dom/server";
      import { proxy, snapshot, subscribe, useSnapshot } from "valtio";
      const state = proxy({ count: 1, nested: { label: "probe" } });
      function Probe() {
        const current = useSnapshot(state);
        return createElement("i", null, \`\${current.nested.label}:\${current.count}\`);
      }
      globalThis.smokeResult = (async () => {
        let notified = 0;
        subscribe(state, () => {
          notified += 1;
        });
        state.count += 1;
        state.count += 1;
        // The library reports both changes in one microtask.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const first = snapshot(state);
        return {
          html: renderToString(createElement(Probe)),
          notified,
          count: first.count,
          stable: snapshot(state) === first,
        };
      })();
    `,
    expected: { html: "<i>probe:3</i>", notified: 1, count: 3, stable: true },
    raw: {
      inputs: [/\/proxy-compare@3\.0\.1\/dist\/index\.js$/u],
      uniqueInputs: [reactCore, /\/valtio@2\.1\.4\/esm\/vanilla\.mjs$/u],
    },
  },

  // A React peer dependency and an entry that only re-exports `jotai/vanilla` and `jotai/react`.
  jotai: {
    ...reactPeer,
    versions: { ...reactVersions, jotai: "2.12.3" },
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
    raw: {
      uniqueInputs: [reactCore, /\/jotai@2\.12\.3\/esm\/vanilla\.mjs$/u],
    },
  },

  // ESM that imports a CommonJS subpath (`use-sync-external-store/shim/index.js`), an ESM
  // subpath (`dequal/lite`), and React as a peer dependency.
  swr: {
    ...reactPeer,
    jsdelivrBuiltVersions: reactBuiltByJsdelivr,
    versions: {
      ...reactVersions,
      swr: "2.3.3",
      dequal: "2.0.3",
      "use-sync-external-store": "1.5.0",
    },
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
    raw: {
      inputs: [
        /\/swr@2\.3\.3\/dist\/index\/index\.mjs$/u,
        /\/use-sync-external-store@1\.5\.0\/shim\/index\.js$/u,
        /\/dequal@2\.0\.3\/lite\/index\.mjs$/u,
      ],
      excludedInputs: [/react-server/u],
    },
  },

  // One large ESM entry that imports one large sibling file.
  three: {
    versions: { three: "0.175.0" },
    source: `
      import { Matrix4, Quaternion, REVISION, Vector3 } from "three";
      const cross = new Vector3(1, 0, 0).cross(new Vector3(0, 1, 0));
      const moved = new Vector3(1, 2, 3).applyMatrix4(new Matrix4().makeTranslation(10, 20, 30));
      globalThis.smokeResult = {
        revision: REVISION,
        length: new Vector3(3, 4, 12).length(),
        cross: cross.toArray(),
        moved: moved.toArray(),
        identity: new Quaternion().toArray(),
      };
    `,
    expected: {
      revision: "175",
      length: 13,
      cross: [0, 0, 1],
      moved: [11, 22, 33],
      identity: [0, 0, 0, 1],
    },
    raw: { inputs: [/\/three@0\.175\.0\/build\/three\.(?:module|core)\.js$/u] },
  },

  // A UMD `main` with no other entry field, and plugin subpaths without an extension.
  dayjs: {
    versions: { dayjs: "1.11.13" },
    source: `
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
    `,
    expected: {
      next: "2024-03-01 00:30",
      iso: "2024-02-29T23:30:00.000Z",
      weekday: "Thursday",
      strict: false,
    },
    raw: {
      inputs: [
        /\/dayjs@1\.11\.13\/dayjs\.min\.js$/u,
        /\/dayjs@1\.11\.13\/plugin\/utc\.js$/u,
        /\/dayjs@1\.11\.13\/plugin\/customParseFormat\.js$/u,
      ],
    },
  },

  // One ESM file selected by `exports`, although `browser` names a UMD file.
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
    raw: {
      inputs: [/\/marked@15\.0\.7\/lib\/marked\.esm\.js$/u],
      excludedInputs: [/\/marked@15\.0\.7\/lib\/marked\.(?:umd\.js|cjs)$/u],
    },
  },

  // `import` conditions select thin ESM wrappers that import the CommonJS core by relative
  // path; the language comes from a wildcard subpath export.
  "highlight-js": {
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
    raw: {
      inputs: [
        /\/highlight\.js@11\.11\.1\/es\/core\.js$/u,
        /\/highlight\.js@11\.11\.1\/lib\/core\.js$/u,
        /\/highlight\.js@11\.11\.1\/es\/languages\/json\.js$/u,
      ],
    },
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
    raw: { inputs: [/\/moment@2\.30\.1\/moment\.js$/u] },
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
    raw: {
      inputs: [/\/classnames@2\.5\.1\/index\.js$/u, /\/classnames@2\.5\.1\/dedupe\.js$/u],
    },
  },

  // CommonJS whose entry chooses a file by `process.env.NODE_ENV`; the app also imports a name
  // that only exists on the object the entry assigns to `module.exports`.
  "prop-types": {
    byProvider: {
      "jsdelivr-esm": {
        // An explicit import of jsDelivr's /npm/prop-types@15.8.1/+esm fails the same way.
        providerLimitation: /No matching export in .* for import "checkPropTypes"/u,
      },
    },
    versions: {
      "prop-types": "15.8.1",
      "loose-envify": "1.4.0",
      "object-assign": "4.1.1",
      "react-is": "16.13.1",
    },
    source: `
      import PropTypes, { checkPropTypes } from "prop-types";
      let thrown;
      try {
        PropTypes.string({ name: 1 }, "name", "Probe");
      } catch (error) {
        thrown = error.name;
      }
      globalThis.smokeResult = {
        thrown,
        // The production build uses one shim for every validator.
        productionShim: PropTypes.string.isRequired === PropTypes.number,
        named: checkPropTypes === PropTypes.checkPropTypes,
      };
    `,
    expected: { thrown: "Invariant Violation", productionShim: true, named: true },
    raw: {
      inputs: [/\/prop-types@15\.8\.1\/factoryWithThrowingShims\.js$/u],
      excludedInputs: [/\/prop-types@15\.8\.1\/factoryWithTypeCheckers\.js$/u, /\/react-is@/u],
    },
  },
};

// The development branch of prop-types loads its real validators and two CommonJS dependencies.
// Only published files see esbuild's `define`; a provider's build has already chosen production.
const propTypesDevelopment = {
  versions: libraries["prop-types"].versions,
  buildOptions: { define: { "process.env.NODE_ENV": '"development"' } },
  source: `
    import PropTypes from "prop-types";
    const messages = [];
    globalThis.console = { error: (message) => messages.push(message) };
    const types = { name: PropTypes.string.isRequired, mode: PropTypes.oneOf(["a", "b"]) };
    PropTypes.checkPropTypes(types, { name: 1, mode: "a" }, "prop", "Probe");
    globalThis.smokeResult = messages;
  `,
  expected: [
    "Warning: Failed prop type: Invalid prop `name` of type `number` supplied to `Probe`, expected `string`.",
  ],
  inputs: [
    /\/prop-types@15\.8\.1\/factoryWithTypeCheckers\.js$/u,
    /\/react-is@16\.13\.1\/cjs\/react-is\.development\.js$/u,
    /\/object-assign@4\.1\.1\/index\.js$/u,
  ],
  excludedInputs: [/\/react-is@16\.13\.1\/cjs\/react-is\.production\.min\.js$/u],
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Matches a file of a pinned package at another exact version, in every provider's URL shape.
// A range URL such as /tslib@^2.1.0 only re-exports the file of the version it resolves to.
// An unscoped name such as `react` must not match the scoped package `@emotion/react`.
function otherVersionsOf(versions) {
  return Object.entries(versions).map(([name, version]) => {
    const notScoped = name.startsWith("@") ? "" : "(?<!/@[\\w.-]+)";
    const notPinned = `(?!${escapeRegExp(version)}(?:[/?]|$))`;
    return new RegExp(`${notScoped}/${escapeRegExp(name)}@${notPinned}\\d+\\.\\d+\\.\\d+`, "u");
  });
}

function withPinCheck(fixture) {
  return {
    ...fixture,
    excludedInputs: [...otherVersionsOf(fixture.versions), ...(fixture.excludedInputs ?? [])],
  };
}

// A library with `esmDeps` or `jsdelivrBuiltVersions` also gets a control case. In the
// provider-built case the pin rewrites the URL of a shared package that the provider's build
// names. In the control that build already names the version the app uses, so the bundle holds
// one copy with no rewrite. The control does not check the other pins.
function libraryCases([name, library]) {
  const { raw, byProvider, esmDeps, jsdelivrBuiltVersions, ...fixture } = library;
  const cases = providerKeys.map((provider) =>
    withPinCheck({
      id: `browser-library-${name}-${provider}`,
      provider,
      ...fixture,
      // Only published files have URLs that name the selected package file.
      ...(rawProviderKeys.includes(provider) ? raw : {}),
      ...byProvider?.[provider],
    }),
  );
  if (esmDeps) {
    cases.push({
      id: `browser-library-${name}-esm-deps-control`,
      provider: "esm",
      ...fixture,
      // esm.sh then builds each library against this version instead of the peer range.
      pluginOptions: { cdnOptions: { cdn: "esm", deps: esmDeps } },
    });
  }
  if (jsdelivrBuiltVersions) {
    cases.push({
      id: `browser-library-${name}-jsdelivr-esm-built-versions-control`,
      provider: "jsdelivr-esm",
      ...fixture,
      // The app pins the versions that jsDelivr's builds of the library already import.
      versions: { ...fixture.versions, ...jsdelivrBuiltVersions },
    });
  }
  return cases;
}

/** Runs popular browser libraries of many publishing shapes through each provider mode. */
export const browserLibraryCases = [
  ...Object.entries(libraries).flatMap(libraryCases),
  ...rawProviderKeys.map((provider) =>
    withPinCheck({
      id: `browser-library-prop-types-development-${provider}`,
      provider,
      ...propTypesDevelopment,
    }),
  ),
];
