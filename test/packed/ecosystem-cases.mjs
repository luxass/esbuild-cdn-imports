// Cases for library ecosystems: groups of packages that work only when they share one instance
// of a core package. Each ecosystem runs on esm.sh, on jsDelivr, and on UNPKG, in two variants:
// - `pinned`: `versions` pins each package of the group to an exact version.
// - `unpinned`: `versions` pins the entry library only, or nothing. The other packages float.
// Each probe runs behaviour that fails when the core is in the bundle twice. A case of the
// `unpinned` variant names no version in its assertions, and it forbids each duplicates report.
//
// A case that does not pass has one of two causes, and its fields say which:
// - Two copies that the plugin reports: the case requires the report (`requiredWarnings`) and
//   has a `pluginLimitation`. A control beside it applies the option that the report names.
// - A limit of the CDN: the case has a `providerLimitation`. A control beside it imports the
//   CDN's own URLs and fails in the same way, and one more control shows the setting that works.
// A probe that needs a global defines it in a banner.

const providerKeys = ["esm", "jsdelivr-auto", "unpkg-raw"];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// An unscoped name such as `react` must not match the scoped package `@emotion/react`.
function packagePathPattern(name) {
  const notScoped = name.startsWith("@") ? "" : "(?<!/@[\\w.-]+)";
  return `${notScoped}/${escapeRegExp(name)}`;
}

/**
 * The module that holds the state of a core package, in each URL shape. esm.sh keeps it in a
 * build file that has the name of the package, and jsDelivr in the `+esm` build of the package.
 * `publishedFile` is the pattern of the published file: UNPKG and each Node build load that.
 * `buildFile` names the build file on esm.sh when it does not have the name of the package.
 */
function coreModule(name, publishedFile, buildFile = name.split("/").at(-1)) {
  const path = packagePathPattern(name);
  const buildFilePattern = `(?:[\\w-]+/)+${escapeRegExp(buildFile)}\\.mjs`;
  return {
    name,
    esm: new RegExp(`${path}@[^/]+/${buildFilePattern}$`, "u"),
    "jsdelivr-auto": new RegExp(`${path}@[^/]+/\\+esm$`, "u"),
    // esm.sh serves a published file with the mark `?raw=true`.
    published: new RegExp(`${path}@[^/]+/${publishedFile}(?:\\?raw=true)?$`, "u"),
  };
}

const cores = {
  react: coreModule("react", "cjs/react\\.production(?:\\.min)?\\.js"),
  preact: coreModule("preact", "dist/preact\\.(?:module\\.js|mjs)"),
  vueReactivity: coreModule("@vue/reactivity", "dist/reactivity\\.esm-bundler\\.js"),
  vueRuntime: coreModule("@vue/runtime-core", "dist/runtime-core\\.esm-bundler\\.js"),
  solid: coreModule("solid-js", "dist/solid\\.js"),
  solidServer: coreModule("solid-js", "dist/server\\.c?js"),
  litHtml: coreModule("lit-html", "lit-html\\.js"),
  litReactiveElement: coreModule("@lit/reactive-element", "reactive-element\\.js"),
  codemirrorState: coreModule("@codemirror/state", "dist/index\\.js"),
  lezerCommon: coreModule("@lezer/common", "dist/index\\.js"),
  prosemirrorModel: coreModule("prosemirror-model", "dist/index\\.js"),
  yjs: coreModule("yjs", "dist/yjs\\.mjs"),
  redux: coreModule("redux", "dist/redux\\.(?:browser\\.)?mjs"),
  immer: coreModule("immer", "dist/immer\\.(?:production\\.)?mjs"),
  mobx: coreModule("mobx", "dist/mobx\\.(?:esm\\.js|mjs)"),
  i18next: coreModule("i18next", "dist/esm/i18next\\.js"),
  emotionReact: coreModule(
    "@emotion/react",
    "dist/emotion-element-[\\w-]+\\.browser\\.esm\\.js",
    "react",
  ),
  signalsCore: coreModule("@preact/signals-core", "dist/signals-core\\.(?:module\\.js|mjs)"),
  // esm.sh builds graphql 16 as one file, and graphql 17 as one file for each module.
  graphqlSchema: {
    ...coreModule("graphql", "type/schema\\.m?js"),
    esm: /\/graphql@[^/]+\/es2022\/(?:graphql|type\/schema)\.mjs$/u,
  },
  postcssNode: coreModule("postcss", "lib/node\\.js"),
  ajvCode: coreModule("ajv", "dist/compile/codegen/code\\.js"),
  vfile: coreModule("vfile", "lib/index\\.js"),
};

// The plugin reports a package that the bundle contains twice. A case that must have one copy
// asserts that none of the three reports appears, and that no pin failed to apply.
const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
  /^Two builds of one package are in the bundle/u,
  /^"versions" pins /u,
];

// Every module ID names an exact version: no tag and no range of the package remains.
function floatingVersionsOf(name) {
  return new RegExp(
    `${packagePathPattern(name)}@(?!\\d+\\.\\d+\\.\\d+(?:[-+][\\w.+-]+)?(?:[/?]|$))`,
    "u",
  );
}

// Matches a file of a pinned package at another exact version, in every provider's URL shape.
// A pin that is a range names no exact version, so it gets no pattern.
function otherVersionsOf(versions) {
  return Object.entries(versions)
    .filter(([, version]) => /^\d+\.\d+\.\d+/u.test(version))
    .map(([name, version]) => {
      const notPinned = `(?!${escapeRegExp(version)}(?:[/?]|$))`;
      return new RegExp(`${packagePathPattern(name)}@${notPinned}\\d+\\.\\d+\\.\\d+`, "u");
    });
}

// The VM has no `console`. A library that logs would fail with a ReferenceError, and a library
// that warns about a second copy of itself would warn unseen. The probes read the messages.
const consoleBanner =
  'globalThis.consoleMessages = []; globalThis.console = Object.fromEntries(["debug", "error", "info", "log", "warn"].map((level) => [level, (...values) => { globalThis.consoleMessages.push(level + ": " + values.join(" ")); }]));';

// The VM has no abort API. These probes never abort, so an inert one is enough.
const abortBanner =
  "globalThis.AbortSignal = class {}; globalThis.AbortController = class { signal = { aborted: false, addEventListener() {}, removeEventListener() {} }; abort() {} };";

// esm.sh adds its substitute for Node's `buffer` to a build that mentions `Buffer`. The
// substitute reads these browser globals while it loads, and the probes never call them.
const esmBufferBanner =
  "globalThis.btoa = globalThis.atob = (text) => text; globalThis.Blob = class {};";

// React 19.1.0 is the pin of each React ecosystem. Each pin in this file is a release from
// before June 2026, so it is older than the five days that the matrix asks for.
const react = { react: "19.1.0", "react-dom": "19.1.0", scheduler: "0.26.0" };
const reactServer = `
  import { createElement } from "react";
  import { renderToString } from "react-dom/server";
`;
// React writes an ID from `useId` in a form that changes between its releases.
const withoutGeneratedIds = `
  function withoutGeneratedIds(html) {
    return html.replace(/ (id|aria-controls|aria-labelledby|aria-describedby)="[^"]*"/g, "");
  }
`;

const preact = { preact: "10.26.9" };

// Vue's packages have one version, and the runtime packages are exact dependencies of `vue`.
const vue = {
  vue: "3.5.13",
  "@vue/reactivity": "3.5.13",
  "@vue/runtime-core": "3.5.13",
  "@vue/runtime-dom": "3.5.13",
  "@vue/server-renderer": "3.5.13",
  "@vue/shared": "3.5.13",
};

// The browser builds of Lit read the first two globals while they load, and the third to tell
// a constructed style sheet from a `css` result. `@lit/context` extends `Event`.
const litBanner =
  "globalThis.document = { createTreeWalker: () => ({}) }; globalThis.HTMLElement = class {}; globalThis.CSSStyleSheet = class {}; globalThis.Event = class { constructor(type) { this.type = type; } stopPropagation() {} composedPath() { return []; } };";

// The browser builds of Emotion make the default style cache only when `HTMLElement` exists,
// and the cache looks for server-rendered style tags when it is made. A server render inserts
// no rule.
const emotionBanner =
  "globalThis.HTMLElement = class {}; globalThis.document = { head: {}, querySelectorAll: () => [] };";

// lib0 binds `crypto.getRandomValues` while it loads and takes each client ID of Yjs from it.
// The awareness protocol starts a timer that the probe stops again.
const yjsBanner = `${consoleBanner} ${esmBufferBanner} globalThis.randomState = 7; globalThis.crypto = { subtle: {}, getRandomValues(array) { for (let index = 0; index < array.length; index++) { globalThis.randomState = (Math.imul(globalThis.randomState, 1103515245) + 12345) >>> 0; array[index] = globalThis.randomState; } return array; } }; globalThis.setInterval = () => 0; globalThis.clearInterval = () => {};`;

// @solidjs/router delegates the click and submit events of links to the document when a router
// is made.
const solidRouterBanner =
  "globalThis.window = globalThis; globalThis.document = { addEventListener() {}, removeEventListener() {} }; globalThis.history = { state: null, length: 1, replaceState(state) { this.state = state; }, pushState(state) { this.state = state; } }; globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};";

const graphqlVersions = {
  graphql: "16.11.0",
  "@graphql-tools/schema": "10.0.23",
  "@graphql-tools/merge": "9.0.24",
  "@graphql-tools/utils": "10.8.6",
  "graphql-tag": "2.12.6",
};
const graphqlSource = `
  import { makeExecutableSchema } from "@graphql-tools/schema";
  import { GraphQLSchema, graphqlSync, isSchema, printSchema } from "graphql";
  import gql from "graphql-tag";
  const typeDefs = gql\`
    type Query {
      hello(name: String!): String!
    }
  \`;
  const resolvers = { Query: { hello: (_root, { name }) => \`Hello \${name}\` } };
  // The schema is made by the copy of graphql that @graphql-tools/schema imports, and it is
  // executed by the copy that the app imports. graphql rejects a schema of another copy.
  const schema = makeExecutableSchema({ typeDefs, resolvers });
  const result = graphqlSync({ schema, source: '{ hello(name: "Ada") }' });
  globalThis.smokeResult = {
    data: result.data,
    errors: result.errors?.map((error) => error.message) ?? null,
    isSchema: isSchema(schema),
    ownClass: schema instanceof GraphQLSchema,
    printed: printSchema(schema),
  };
`;
const graphqlResult = {
  data: { hello: "Hello Ada" },
  errors: null,
  isSchema: true,
  ownClass: true,
  printed: "type Query {\n  hello(name: String!): String!\n}",
};

const jsdelivr = "https://cdn.jsdelivr.net/npm";

// jsDelivr puts the files of a package that a subpath imports by relative path into the build of
// that subpath. Each build of a subpath then has its own copy of the shared file.
// `jotai/utils` of jotai 3 hydrates the default store of its own copy, and the provider's store
// keeps the first value.
const jotaiSecondStore = /\+ {3}html: '<i>4<\/i>'/u;
// `swr/immutable` and `swr/infinite` read the config context of their own copies.
const swrSecondConfig = /\+ {3}html: '<i>probe\|\|<\/i>'/u;

// This release of the router declares the peer range solid-js@^1.8.6, and the app's own import
// means `latest`, which is Solid 2. The two requests cannot share a version.
const twoSolidVersionsReport =
  /^Two versions of one package are in the bundle: solid-js@2\.\d+\.\d+, which fixture\.js imports as solid-js@latest, and solid-js@1\.\d+\.\d+, which @solidjs\/router@0\.15\.3 imports(?: as solid-js@\^1\.8\.6)?\..* add versions: \{ "solid-js": "1\.\d+\.\d+" \} to the plugin options\./u;
// The error of an effect of Solid 2 that runs in a component of Solid 1.
const secondSolidCopy = /Cannot read properties of undefined \(reading 'effect'\)/u;

const compatAlias = { react: "preact/compat" };

const ecosystems = {
  // The store of the toolkit reaches the hook of react-redux through a React context.
  "react-redux-toolkit": {
    cores: [cores.react, cores.redux],
    pinned: {
      ...react,
      "react-redux": "9.2.0",
      "@reduxjs/toolkit": "2.8.2",
      redux: "5.0.1",
      "redux-thunk": "3.1.0",
      immer: "10.1.1",
      reselect: "5.1.1",
      "use-sync-external-store": "1.5.0",
    },
    unpinned: {},
    floating: ["react", "react-dom", "react-redux", "@reduxjs/toolkit", "redux"],
    source: `
      ${reactServer}
      import { configureStore, createSlice } from "@reduxjs/toolkit";
      import { Provider, useSelector, useStore } from "react-redux";
      import { isAction } from "redux";
      const counter = createSlice({
        name: "counter",
        initialState: { value: 4 },
        reducers: {
          added(state, action) {
            state.value += action.payload;
          },
        },
      });
      const store = configureStore({ reducer: { counter: counter.reducer } });
      const action = counter.actions.added(3);
      store.dispatch(action);
      function Probe() {
        const value = useSelector((state) => state.counter.value);
        return createElement("b", null, value, useStore() === store ? " same store" : " other");
      }
      globalThis.smokeResult = {
        html: renderToString(createElement(Provider, { store }, createElement(Probe))),
        state: store.getState(),
        isAction: isAction(action),
      };
    `,
    expected: {
      html: "<b>7<!-- --> same store</b>",
      state: { counter: { value: 7 } },
      isAction: true,
    },
  },

  // The router gives the location and the route match to its hooks through React contexts.
  "react-router": {
    cores: [cores.react],
    pinned: { ...react, "react-router": "7.6.0" },
    unpinned: {},
    floating: ["react", "react-dom", "react-router"],
    // react-router 8 makes a `URL` while it loads. The VM has none, so the bundle runs under Node.
    runtime: "node",
    source: `
      ${reactServer}
      import { MemoryRouter, Route, Routes, generatePath, matchPath, useLocation, useParams } from "react-router";
      function User() {
        const { id } = useParams();
        const { pathname } = useLocation();
        return createElement("b", null, \`\${id}@\${pathname}\`);
      }
      const routes = createElement(
        Routes,
        null,
        createElement(Route, { path: "/users/:id", element: createElement(User) }),
        createElement(Route, { path: "*", element: createElement("i", null, "none") }),
      );
      const tree = createElement(MemoryRouter, { initialEntries: ["/users/7"] }, routes);
      globalThis.smokeResult = {
        html: renderToString(tree),
        params: matchPath("/users/:id", "/users/9").params,
        path: generatePath("/users/:id", { id: 11 }),
      };
    `,
    expected: { html: "<b>7@/users/7</b>", params: { id: "9" }, path: "/users/11" },
  },

  // The app checks the cache of the client against the class of its own import of the core.
  "tanstack-react-query": {
    cores: [
      cores.react,
      coreModule("@tanstack/query-core", "build/modern/queryClient\\.js", "query-core"),
    ],
    pinned: { ...react, "@tanstack/react-query": "5.76.1", "@tanstack/query-core": "5.76.0" },
    unpinned: {},
    floating: ["react", "react-dom", "@tanstack/react-query", "@tanstack/query-core"],
    buildOptions: { banner: { js: abortBanner } },
    source: `
      ${reactServer}
      import { QueryCache, QueryObserver } from "@tanstack/query-core";
      import { QueryClient, QueryClientProvider, dehydrate, useQuery } from "@tanstack/react-query";
      const client = new QueryClient();
      const queryKey = ["user", 7];
      function Probe() {
        const { data, status } = useQuery({ queryKey, queryFn: () => ({ name: "never" }), staleTime: Infinity });
        return createElement("b", null, \`\${status}:\${data.name}\`);
      }
      globalThis.smokeResult = (async () => {
        await client.prefetchQuery({ queryKey, queryFn: async () => ({ name: "Ada" }) });
        const observer = new QueryObserver(client, { queryKey });
        return {
          html: renderToString(createElement(QueryClientProvider, { client }, createElement(Probe))),
          cached: client.getQueryData(queryKey),
          observed: observer.getCurrentResult().data,
          ownCache: client.getQueryCache() instanceof QueryCache,
          dehydrated: dehydrate(client).queries.length,
        };
      })();
    `,
    expected: {
      html: "<b>success:Ada</b>",
      cached: { name: "Ada" },
      observed: { name: "Ada" },
      ownCache: true,
      dehydrated: 1,
    },
  },

  // The form methods reach the field through the form context of react-hook-form.
  "react-hook-form": {
    cores: [cores.react],
    pinned: { ...react, "react-hook-form": "7.56.4" },
    unpinned: {},
    floating: ["react", "react-dom", "react-hook-form"],
    source: `
      ${reactServer}
      import { FormProvider, useForm, useFormContext, useWatch } from "react-hook-form";
      function Field() {
        const { getValues, register } = useFormContext();
        const city = useWatch({ name: "city" });
        const { name } = register("name");
        return createElement("input", { name, defaultValue: getValues("name"), "data-city": city });
      }
      function Form() {
        const methods = useForm({ defaultValues: { name: "Ada", city: "London" } });
        return createElement(FormProvider, methods, createElement(Field));
      }
      globalThis.smokeResult = renderToString(createElement(Form));
    `,
    expected: '<input data-city="London" name="name" value="Ada"/>',
  },

  // `jotai/utils` reads the store of the provider through the context of `jotai/react`. With a
  // second copy of it, the hook hydrates the default store and the provider's store keeps 2.
  "jotai-utils": {
    // jotai 2 keeps the store context in one file, and jotai 3 in the file of the provider.
    cores: [
      cores.react,
      {
        ...coreModule("jotai", "(?:esm/react\\.mjs|dist/react/Provider\\.js)", "react"),
        "jsdelivr-auto": /\/jotai@[^/]+\/(?:react\/)?\+esm$/u,
      },
    ],
    pinned: { ...react, jotai: "2.12.5" },
    unpinned: {},
    floating: ["react", "react-dom", "jotai"],
    source: `
      ${reactServer}
      import { Provider, atom, createStore, useAtomValue } from "jotai";
      import { RESET, atomWithReset, useHydrateAtoms } from "jotai/utils";
      const countAtom = atomWithReset(2);
      const doubledAtom = atom((get) => get(countAtom) * 2);
      const store = createStore();
      function Probe() {
        useHydrateAtoms([[countAtom, 21]]);
        return createElement("i", null, useAtomValue(doubledAtom));
      }
      const html = renderToString(createElement(Provider, { store }, createElement(Probe)));
      const hydrated = store.get(doubledAtom);
      store.set(countAtom, RESET);
      globalThis.smokeResult = { html, hydrated, reset: store.get(countAtom) };
    `,
    expected: { html: "<i>42</i>", hydrated: 42, reset: 2 },
    byCase: {
      "unpinned-jsdelivr-auto": { providerLimitation: jotaiSecondStore },
    },
    controls: [
      // The same imports as jsDelivr's own URLs fail in the same way.
      {
        variant: "unpinned",
        provider: "jsdelivr-auto",
        suffix: "canonical-url-control",
        importUrls: {
          jotai: `${jsdelivr}/jotai@3/+esm`,
          "jotai/utils": `${jsdelivr}/jotai@3/utils/+esm`,
        },
        providerLimitation: jotaiSecondStore,
        floating: ["react", "react-dom"],
        coreInputs: [cores.react["jsdelivr-auto"], /\/jotai@3\/\+esm$/u],
      },
      // Published files keep the relative imports, so each file is in the bundle one time.
      {
        variant: "unpinned",
        provider: "jsdelivr-auto",
        suffix: "published-control",
        pluginOptions: { packages: { jotai: { mode: "published" } } },
        coreInputs: [cores.react["jsdelivr-auto"], /\/jotai@[^/]+\/dist\/react\/Provider\.js$/u],
      },
    ],
  },

  // The styled component reads the theme from the context of @emotion/react. With a second
  // copy of it, the theme is empty and the class name is another one.
  "emotion-styled": {
    cores: [cores.react, cores.emotionReact],
    pinned: {
      ...react,
      "@emotion/react": "11.14.0",
      "@emotion/styled": "11.14.0",
      "@emotion/cache": "11.14.0",
      "@emotion/serialize": "1.3.3",
      "@emotion/utils": "1.4.2",
    },
    unpinned: {},
    floating: ["react", "react-dom", "@emotion/react", "@emotion/styled"],
    buildOptions: { banner: { js: emotionBanner } },
    source: `
      ${reactServer}
      import { ThemeProvider, css } from "@emotion/react";
      import styled from "@emotion/styled";
      const Button = styled.button\`
        color: \${(props) => props.theme.accent};
      \`;
      const expectedStyle = css\`
        color: teal;
      \`;
      const tree = createElement(
        ThemeProvider,
        { theme: { accent: "teal" } },
        createElement(Button, null, "ok"),
      );
      const html = renderToString(tree);
      globalThis.smokeResult = { html, themed: html.includes(\`class="css-\${expectedStyle.name}"\`) };
    `,
    expected: { html: '<button class="css-fpiud">ok</button>', themed: true },
  },

  // Without a window, styled-components collects its rules in a server style sheet.
  "styled-components": {
    cores: [cores.react],
    pinned: { ...react, "styled-components": "6.1.18" },
    // The browser build of styled-components 6.7 has no server style sheet: without a document
    // it throws its error 20.
    unpinned: { "styled-components": "6.1.18" },
    floating: ["react", "react-dom"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import styled, { ServerStyleSheet, ThemeProvider, isStyledComponent } from "styled-components";
      const Title = styled.h1\`
        color: \${(props) => props.theme.accent};
      \`;
      const sheet = new ServerStyleSheet();
      const tree = createElement(
        ThemeProvider,
        { theme: { accent: "teal" } },
        createElement(Title, null, "hi"),
      );
      const html = renderToString(sheet.collectStyles(tree));
      globalThis.smokeResult = {
        // The class names hold a hash of the version of styled-components.
        html: html.replace(/ class="[^"]*"/, ""),
        classes: /^<h1 class="sc-[\\w-]+ [\\w-]+">/.test(html),
        rule: /\\{color:teal;\\}/.test(sheet.getStyleTags()),
        styled: isStyledComponent(Title),
        messages: globalThis.consoleMessages,
      };
    `,
    expected: { html: "<h1>hi</h1>", classes: true, rule: true, styled: true, messages: [] },
  },

  // The i18next instance reaches the hook through react-i18next.
  "react-i18next": {
    cores: [cores.react, cores.i18next],
    pinned: { ...react, "react-i18next": "15.5.1", i18next: "25.1.2" },
    unpinned: {},
    floating: ["react", "react-dom", "react-i18next", "i18next"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import i18next from "i18next";
      import { I18nextProvider, Trans, initReactI18next, useTranslation } from "react-i18next";
      const resources = {
        de: { translation: { greeting: "Hallo {{name}}", count_one: "{{count}} Datei", count_other: "{{count}} Dateien", rich: "Hallo <1>{{name}}</1>" } },
      };
      function Probe() {
        const { t, i18n } = useTranslation();
        return createElement("b", null, [t("greeting", { name: "Ada" }), t("count", { count: 3 }), i18n.language].join("|"));
      }
      function Rich() {
        return createElement(Trans, { i18nKey: "rich", values: { name: "Ada" }, components: { 1: createElement("i") } });
      }
      globalThis.smokeResult = (async () => {
        const i18n = i18next.createInstance();
        await i18n.use(initReactI18next).init({ lng: "de", resources, interpolation: { escapeValue: false } });
        const tree = createElement(I18nextProvider, { i18n }, createElement(Probe), createElement(Rich));
        return { html: renderToString(tree), direct: i18n.t("count", { count: 1 }) };
      })();
    `,
    expected: {
      html: "<b>Hallo Ada|3 Dateien|de</b>Hallo <i>Ada</i>",
      direct: "1 Datei",
    },
  },

  // The hooks of @xstate/react subscribe to an actor that the app made with its own xstate.
  "xstate-react": {
    cores: [cores.react],
    pinned: {
      ...react,
      "@xstate/react": "5.0.5",
      xstate: "5.19.4",
      "use-sync-external-store": "1.5.0",
    },
    unpinned: {},
    floating: ["react", "react-dom", "@xstate/react", "xstate"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import { createActorContext, useMachine, useSelector } from "@xstate/react";
      import { Actor, assign, createActor, createMachine } from "xstate";
      const machine = createMachine({
        id: "toggle",
        initial: "off",
        context: { count: 0 },
        states: {
          off: { on: { TOGGLE: { target: "on", actions: assign({ count: ({ context }) => context.count + 1 }) } } },
          on: { on: { TOGGLE: "off" } },
        },
      });
      const actor = createActor(machine).start();
      actor.send({ type: "TOGGLE" });
      const ToggleContext = createActorContext(machine);
      let ownActor;
      function Shared() {
        const value = useSelector(actor, (snapshot) => snapshot.value);
        const count = useSelector(actor, (snapshot) => snapshot.context.count);
        return createElement("b", null, \`\${value}:\${count}\`);
      }
      function Fresh() {
        const [snapshot, , actorRef] = useMachine(machine);
        ownActor = actorRef instanceof Actor;
        return createElement("i", null, snapshot.value);
      }
      function Provided() {
        return createElement("u", null, ToggleContext.useSelector((snapshot) => snapshot.value));
      }
      const tree = createElement(
        ToggleContext.Provider,
        null,
        createElement(Shared),
        createElement(Fresh),
        createElement(Provided),
      );
      globalThis.smokeResult = { html: renderToString(tree), ownActor };
    `,
    expected: { html: "<b>on:1</b><i>off</i><u>off</u>", ownActor: true },
  },

  // MobX counts its copies on the global object, and the observer of mobx-react-lite tracks
  // the observables of the app only through the same copy.
  "mobx-react-lite": {
    cores: [cores.react, cores.mobx],
    pinned: {
      ...react,
      "mobx-react-lite": "4.1.0",
      mobx: "6.13.7",
      "use-sync-external-store": "1.5.0",
    },
    unpinned: {},
    floating: ["react", "react-dom", "mobx-react-lite", "mobx"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import { makeAutoObservable } from "mobx";
      import { observer, useLocalObservable } from "mobx-react-lite";
      const store = makeAutoObservable({
        count: 2,
        get doubled() {
          return this.count * 2;
        },
        increment() {
          this.count++;
        },
      });
      store.increment();
      const Probe = observer(() => {
        const local = useLocalObservable(() => ({ step: 5 }));
        return createElement("b", null, store.doubled + local.step);
      });
      globalThis.smokeResult = {
        html: renderToString(createElement(Probe)),
        copies: globalThis.__mobxInstanceCount,
        messages: globalThis.consoleMessages,
      };
    `,
    expected: { html: "<b>11</b>", copies: 1, messages: [] },
    // The builds name `react-dom` with no version ("/react-dom?target=es2022",
    // "/npm/react-dom/+esm"), because the library does not declare it. The pin still applies.
    // The published files of the library import `react-dom` by name, so the pin applies.
    controls: ["esm", "jsdelivr-auto"].map((provider) => ({
      variant: "pinned",
      provider,
      suffix: "published-control",
      pluginOptions: { packages: { "mobx-react-lite": { mode: "published" } } },
    })),
  },

  // The hook reads the context of the boundary, and both run in the React of the renderer.
  "react-error-boundary": {
    cores: [cores.react],
    pinned: { ...react, "react-error-boundary": "6.0.0" },
    unpinned: {},
    floating: ["react", "react-dom", "react-error-boundary"],
    source: `
      ${reactServer}
      import { ErrorBoundary, useErrorBoundary, withErrorBoundary } from "react-error-boundary";
      function Probe() {
        const { resetBoundary, showBoundary } = useErrorBoundary();
        return createElement("b", null, \`\${typeof resetBoundary}:\${typeof showBoundary}\`);
      }
      const fallback = createElement("i", null, "failed");
      const Wrapped = withErrorBoundary(Probe, { fallback });
      globalThis.smokeResult = {
        html: renderToString(createElement(ErrorBoundary, { fallback }, createElement(Probe))),
        wrapped: renderToString(createElement(Wrapped)),
        name: Wrapped.displayName,
      };
    `,
    expected: {
      html: "<b>function:function</b>",
      wrapped: "<b>function:function</b>",
      name: "withErrorBoundary(Probe)",
    },
  },

  // The tabs read the direction from the context of @radix-ui/react-direction, which the app
  // provides with its own import. The trigger renders its child through the slot.
  "radix-slot-tabs": {
    cores: [
      cores.react,
      coreModule("@radix-ui/react-direction", "dist/index\\.mjs"),
      coreModule("@radix-ui/react-slot", "dist/index\\.mjs"),
    ],
    pinned: {
      ...react,
      "@radix-ui/react-slot": "1.2.3",
      "@radix-ui/react-tabs": "1.1.12",
      "@radix-ui/react-direction": "1.1.1",
      "@radix-ui/react-primitive": "2.1.3",
    },
    unpinned: {},
    floating: [
      "react",
      "react-dom",
      "@radix-ui/react-slot",
      "@radix-ui/react-tabs",
      "@radix-ui/react-direction",
    ],
    source: `
      ${reactServer}
      ${withoutGeneratedIds}
      import { DirectionProvider } from "@radix-ui/react-direction";
      import { Slot } from "@radix-ui/react-slot";
      import * as Tabs from "@radix-ui/react-tabs";
      const trigger = createElement(
        Tabs.Trigger,
        { value: "first", asChild: true },
        createElement("a", { href: "#first" }, "First"),
      );
      const content = createElement(
        Tabs.Content,
        { value: "first" },
        createElement(Slot, { className: "slotted" }, createElement("i", null, "body")),
      );
      const tabs = createElement(
        Tabs.Root,
        { defaultValue: "first" },
        createElement(Tabs.List, null, trigger),
        content,
      );
      const html = renderToString(createElement(DirectionProvider, { dir: "rtl" }, tabs));
      globalThis.smokeResult = withoutGeneratedIds(html);
    `,
    expected:
      '<div dir="rtl" data-orientation="horizontal"><div role="tablist" aria-orientation="horizontal" tabindex="-1" data-orientation="horizontal" style="outline:none"><a href="#first" type="button" role="tab" aria-selected="true" data-state="active" tabindex="-1" data-orientation="horizontal" data-radix-collection-item="">First</a></div><div data-state="active" data-orientation="horizontal" role="tabpanel" tabindex="0" style="animation-duration:0s"><i class="slotted">body</i></div></div>',
  },

  // The interaction hooks share the context that `useFloating` returns.
  "floating-ui-react": {
    cores: [cores.react],
    pinned: {
      ...react,
      "@floating-ui/react": "0.27.8",
      "@floating-ui/react-dom": "2.1.2",
      "@floating-ui/dom": "1.7.0",
      "@floating-ui/core": "1.7.0",
      "@floating-ui/utils": "0.2.9",
    },
    unpinned: {},
    floating: ["react", "react-dom", "@floating-ui/react"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      ${withoutGeneratedIds}
      import { useFloating, useInteractions, useRole } from "@floating-ui/react";
      function Probe() {
        const { context, floatingStyles, refs } = useFloating({ open: true, placement: "top" });
        const role = useRole(context, { role: "tooltip" });
        const { getFloatingProps, getReferenceProps } = useInteractions([role]);
        return createElement(
          "div",
          null,
          createElement("button", { ref: refs.setReference, ...getReferenceProps() }, context.placement),
          createElement("div", { ref: refs.setFloating, style: floatingStyles, ...getFloatingProps() }, "tip"),
        );
      }
      const html = renderToString(createElement(Probe));
      globalThis.smokeResult = {
        html: withoutGeneratedIds(html),
        described: /<button aria-describedby="[^"]+">/.test(html),
      };
    `,
    expected: {
      html: '<div><button>top</button><div style="position:absolute;left:0;top:0" tabindex="-1" data-floating-ui-focusable="" role="tooltip">tip</div></div>',
      described: true,
    },
  },

  // A server render of a motion component, with a motion value that a hook of the same
  // package makes.
  "framer-motion": {
    cores: [cores.react],
    pinned: {
      ...react,
      "framer-motion": "12.12.1",
      "motion-dom": "12.12.1",
      "motion-utils": "12.12.1",
    },
    unpinned: {},
    floating: ["react", "react-dom", "framer-motion", "motion-dom", "motion-utils"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import { MotionConfig, motion, useMotionValue, useTransform } from "framer-motion";
      import { isMotionValue } from "motion-dom";
      let ownMotionValue;
      function Probe() {
        const x = useMotionValue(5);
        const doubled = useTransform(x, (value) => value * 2);
        ownMotionValue = isMotionValue(doubled);
        return createElement(motion.div, { initial: { opacity: 0, x: 10 }, animate: { opacity: 1 } }, doubled.get());
      }
      const tree = createElement(MotionConfig, { reducedMotion: "never" }, createElement(Probe));
      // framer-motion 15 renders a hidden initial opacity as 0.001, and 14 as 0. The case
      // floats with latest, so both count as the initial style.
      const html = renderToString(tree).replace("opacity:0.001;", "opacity:0;");
      globalThis.smokeResult = { html, ownMotionValue };
    `,
    expected: {
      html: '<div style="opacity:0;transform:translateX(10px)">10</div>',
      ownMotionValue: true,
    },
    // esm.sh's build names `@emotion/is-prop-valid` with no version; the pin still applies.
  },

  // `swr/immutable` and `swr/infinite` read the fallback of the app's SWRConfig through the
  // context of `swr/_internal`.
  "swr-subpaths": {
    cores: [cores.react],
    pinned: { ...react, swr: "2.3.3", "use-sync-external-store": "1.5.0", dequal: "2.0.3" },
    unpinned: {},
    floating: ["react", "react-dom", "swr"],
    source: `
      ${reactServer}
      import useSWR, { SWRConfig, unstable_serialize } from "swr";
      import useSWRImmutable from "swr/immutable";
      import useSWRInfinite, { unstable_serialize as serializeInfinite } from "swr/infinite";
      const key = ["user", 7];
      const getPageKey = (index) => ["page", index];
      function Probe() {
        const { data } = useSWR(key, () => "fetched");
        const { data: immutable } = useSWRImmutable(key, () => "fetched");
        const { data: pages } = useSWRInfinite(getPageKey, () => "fetched");
        return createElement("i", null, [data, immutable, pages?.join("+")].join("|"));
      }
      const fallback = {
        [unstable_serialize(key)]: "probe",
        [serializeInfinite(getPageKey)]: ["first", "second"],
      };
      const tree = createElement(SWRConfig, { value: { fallback } }, createElement(Probe));
      globalThis.smokeResult = { html: renderToString(tree), key: serializeInfinite(getPageKey) };
    `,
    expected: { html: "<i>probe|probe|first+second</i>", key: '$inf$@"page",0,' },
    byProvider: { "jsdelivr-auto": { providerLimitation: swrSecondConfig } },
    controls: [
      // The same imports as jsDelivr's own URLs fail in the same way.
      ...Object.entries({ pinned: "2.3.3", unpinned: "2" }).map(([variant, version]) => ({
        variant,
        provider: "jsdelivr-auto",
        suffix: "canonical-url-control",
        importUrls: {
          swr: `${jsdelivr}/swr@${version}/+esm`,
          "swr/immutable": `${jsdelivr}/swr@${version}/immutable/+esm`,
          "swr/infinite": `${jsdelivr}/swr@${version}/infinite/+esm`,
        },
        providerLimitation: swrSecondConfig,
        floating: ["react", "react-dom"],
      })),
      // Published files keep the relative imports, so each file is in the bundle one time.
      ...["pinned", "unpinned"].map((variant) => ({
        variant,
        provider: "jsdelivr-auto",
        suffix: "published-control",
        pluginOptions: { packages: { swr: { mode: "published" } } },
      })),
    ],
  },

  // The shim, its selector variant, and zustand's store hook that is built on the variant.
  "use-sync-external-store": {
    cores: [cores.react],
    pinned: { ...react, "use-sync-external-store": "1.5.0", zustand: "5.0.3" },
    unpinned: {},
    floating: ["react", "react-dom", "use-sync-external-store", "zustand"],
    source: `
      ${reactServer}
      import { useSyncExternalStore } from "use-sync-external-store/shim";
      import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
      import { shallow } from "zustand/shallow";
      import { createWithEqualityFn } from "zustand/traditional";
      const state = { user: { name: "Ada" }, count: 4 };
      const subscribe = () => () => {};
      const getSnapshot = () => state;
      const useCounter = createWithEqualityFn(() => ({ count: 6, tags: ["a", "b"] }), shallow);
      function Probe() {
        const whole = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
        const name = useSyncExternalStoreWithSelector(subscribe, getSnapshot, getSnapshot, (snapshot) => snapshot.user.name);
        const tags = useCounter((snapshot) => snapshot.tags);
        return createElement("b", null, [whole.count, name, tags.join("+")].join("|"));
      }
      globalThis.smokeResult = renderToString(createElement(Probe));
    `,
    expected: "<b>4|Ada|a+b</b>",
  },

  // The router's hooks run in the Preact that preact-render-to-string renders with.
  "wouter-preact": {
    cores: [cores.preact],
    pinned: { ...preact, "wouter-preact": "3.7.0", "preact-render-to-string": "6.5.13" },
    unpinned: {},
    floating: ["preact", "wouter-preact", "preact-render-to-string"],
    source: `
      import { h } from "preact";
      import { renderToString } from "preact-render-to-string";
      import { Route, Router, Switch, useLocation, useParams } from "wouter-preact";
      import { memoryLocation } from "wouter-preact/memory-location";
      function User() {
        const { id } = useParams();
        const [location] = useLocation();
        return h("b", null, \`\${id}@\${location}\`);
      }
      const { hook, navigate, history } = memoryLocation({ path: "/users/7", record: true });
      const routes = h(
        Switch,
        null,
        h(Route, { path: "/users/:id", component: User }),
        h(Route, null, h("i", null, "none")),
      );
      const first = renderToString(h(Router, { hook }, routes));
      navigate("/nowhere");
      globalThis.smokeResult = { first, second: renderToString(h(Router, { hook }, routes)), history };
    `,
    expected: {
      first: "<b>7@/users/7</b>",
      second: "<i>none</i>",
      history: ["/users/7", "/nowhere"],
    },
  },

  // The signal hooks run in the library's Preact, and a signal of the app's own import of the
  // core must reach an effect of the library.
  "preact-signals": {
    cores: [cores.preact, cores.signalsCore],
    pinned: {
      ...preact,
      "@preact/signals": "2.0.4",
      "@preact/signals-core": "1.8.0",
      "preact-render-to-string": "6.5.13",
    },
    unpinned: {},
    floating: ["preact", "@preact/signals", "@preact/signals-core", "preact-render-to-string"],
    source: `
      import { computed, effect, useComputed, useSignal } from "@preact/signals";
      import { signal } from "@preact/signals-core";
      import { h } from "preact";
      import { renderToString } from "preact-render-to-string";
      const count = signal(1);
      const doubled = computed(() => count.value * 2);
      const seen = [];
      effect(() => {
        seen.push(doubled.value);
      });
      count.value = 5;
      function Probe() {
        const local = useSignal(3);
        const total = useComputed(() => local.value + doubled.value);
        return h("b", null, total.value);
      }
      globalThis.smokeResult = { html: renderToString(h(Probe)), seen };
    `,
    expected: { html: "<b>13</b>", seen: [2, 10] },
  },

  // The app is written for Preact, and esbuild's `alias` sends the `react` of a React library
  // to `preact/compat`. The hook of the library must run in the Preact that renders.
  "preact-compat-alias": {
    cores: [cores.preact],
    pinned: { ...preact, zustand: "5.0.3", "preact-render-to-string": "6.5.13" },
    unpinned: {},
    floating: ["preact", "zustand", "preact-render-to-string"],
    buildOptions: { alias: { ...compatAlias, "react-dom": "preact/compat" } },
    source: `
      import { h } from "preact";
      import { useState } from "preact/hooks";
      import { renderToString } from "preact-render-to-string";
      import { create } from "zustand";
      const useCounter = create(() => ({ count: 4 }));
      function Probe() {
        const [step] = useState(3);
        return h("b", null, useCounter((state) => state.count) + step);
      }
      globalThis.smokeResult = renderToString(h(Probe));
    `,
    expected: "<b>7</b>",
    // On esm.sh the `build.alias` setting of the plugin asks the CDN for the same replacement.
    // esm.sh's build of zustand then names the target with no version, as
    // "/preact/compat?target=es2022", because zustand does not declare preact.
    controls: [
      ...["pinned", "unpinned"].map((variant) => ({
        variant,
        provider: "esm",
        suffix: "build-alias-control",
        pluginOptions: { packages: { zustand: { build: { alias: compatAlias } } } },
      })),
      // The global setting also applies to the build of Preact itself. The app then has
      // Preact from the build with the alias, and the URL with no version brings the build
      // without it.
      {
        variant: "unpinned",
        provider: "esm",
        suffix: "global-build-alias-control",
        pluginOptions: { build: { alias: compatAlias } },
      },
    ],
  },

  // The app and the library must share the reactivity of Vue: a watcher of the app's Vue
  // tracks the state of a store only when Pinia made that state with the same copy.
  "pinia-vue": {
    cores: [cores.vueReactivity],
    pinned: { ...vue, pinia: "3.0.2" },
    unpinned: {},
    floating: ["vue", "pinia", "@vue/reactivity", "@vue/runtime-core"],
    buildOptions: { banner: { js: `${consoleBanner} ${esmBufferBanner}` } },
    source: `
      import { createPinia, defineStore, setActivePinia, storeToRefs } from "pinia";
      import { isRef, nextTick, watchEffect } from "vue";
      const pinia = createPinia();
      setActivePinia(pinia);
      const useCounter = defineStore("counter", {
        state: () => ({ count: 1 }),
        getters: { doubled: (state) => state.count * 2 },
        actions: {
          increment() {
            this.count++;
          },
        },
      });
      globalThis.smokeResult = (async () => {
        const store = useCounter();
        const seen = [];
        watchEffect(() => seen.push(store.doubled));
        store.increment();
        await nextTick();
        store.$patch({ count: 10 });
        await nextTick();
        return { seen, state: pinia.state.value, isRef: isRef(storeToRefs(store).count) };
      })();
    `,
    expected: { seen: [2, 4, 20], state: { counter: { count: 10 } }, isRef: true },
  },

  // The router keeps the current route in a ref of its Vue. A watcher of the app's Vue runs
  // again after a navigation only when it tracks that ref. Vue shares the current component
  // between its copies on purpose, so the injected route alone does not show a second copy.
  "vue-router": {
    cores: [cores.vueReactivity, cores.vueRuntime],
    pinned: { ...vue, "vue-router": "4.5.1" },
    unpinned: {},
    floating: ["vue", "vue-router", "@vue/reactivity", "@vue/runtime-core"],
    buildOptions: { banner: { js: `${consoleBanner} ${esmBufferBanner}` } },
    source: `
      import { createSSRApp, h, nextTick, watchEffect } from "vue";
      import { RouterView, createMemoryHistory, createRouter, useRoute } from "vue-router";
      import { renderToString } from "vue/server-renderer";
      const User = {
        setup() {
          const route = useRoute();
          return () => h("b", \`\${route.params.id}@\${route.path}\`);
        },
      };
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/users/:id", name: "user", component: User },
          { path: "/:rest(.*)", component: { render: () => h("i", "none") } },
        ],
      });
      globalThis.smokeResult = (async () => {
        const app = createSSRApp({ render: () => h(RouterView) });
        app.use(router);
        const seen = [];
        watchEffect(() => seen.push(router.currentRoute.value.fullPath));
        await router.push("/users/7");
        await router.isReady();
        const html = await renderToString(app);
        await router.push("/users/9");
        await nextTick();
        return { html, seen, resolved: router.resolve({ name: "user", params: { id: 11 } }).href };
      })();
    `,
    expected: {
      html: "<b>7@/users/7</b>",
      seen: ["/", "/users/7", "/users/9"],
      resolved: "/users/11",
    },
  },

  // A watcher of the app's Vue must track a ref that VueUse made, and a watcher of VueUse
  // must track a ref that the app made.
  "vueuse-core": {
    cores: [cores.vueReactivity],
    pinned: { ...vue, "@vueuse/core": "13.2.0", "@vueuse/shared": "13.2.0" },
    unpinned: {},
    floating: ["vue", "@vueuse/core", "@vueuse/shared", "@vue/reactivity"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { useCounter, useToggle, whenever } from "@vueuse/core";
      import { computed, nextTick, ref, watchEffect } from "vue";
      globalThis.smokeResult = (async () => {
        const { count, inc } = useCounter(1);
        const seen = [];
        watchEffect(() => seen.push(count.value));
        const [flag, toggle] = useToggle(false);
        const label = computed(() => (flag.value ? "on" : "off"));
        const labels = [label.value];
        const ready = ref(false);
        let fired = 0;
        whenever(ready, () => fired++);
        inc(4);
        toggle();
        ready.value = true;
        await nextTick();
        labels.push(label.value);
        return { seen, labels, fired };
      })();
    `,
    expected: { seen: [1, 5], labels: ["off", "on"], fired: 1 },
  },

  // The locale of vue-i18n is a ref of its Vue. A watcher of the app's Vue translates again
  // only when it tracks that ref.
  "vue-i18n": {
    cores: [cores.vueReactivity, cores.vueRuntime],
    pinned: {
      ...vue,
      "vue-i18n": "11.1.3",
      "@intlify/core-base": "11.1.3",
      "@intlify/shared": "11.1.3",
      "@intlify/message-compiler": "11.1.3",
    },
    unpinned: {},
    floating: ["vue", "vue-i18n", "@vue/reactivity", "@vue/runtime-core"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { createSSRApp, h, nextTick, watchEffect } from "vue";
      import { createI18n, useI18n } from "vue-i18n";
      import { renderToString } from "vue/server-renderer";
      const i18n = createI18n({
        legacy: false,
        locale: "en",
        messages: { en: { hello: "Hello {name}" }, de: { hello: "Hallo {name}" } },
      });
      const Probe = {
        setup() {
          const { t, locale } = useI18n();
          return () => h("b", \`\${t("hello", { name: "Ada" })}|\${locale.value}\`);
        },
      };
      globalThis.smokeResult = (async () => {
        const seen = [];
        watchEffect(() => seen.push(i18n.global.t("hello", { name: "Ada" })));
        i18n.global.locale.value = "de";
        await nextTick();
        const app = createSSRApp(Probe);
        app.use(i18n);
        return { seen, html: await renderToString(app) };
      })();
    `,
    expected: { seen: ["Hello Ada", "Hallo Ada"], html: "<b>Hallo Ada|de</b>" },
  },

  // An effect of the app's solid-js reads the params and the location of the router. With a
  // second copy of solid-js, the effect does not track them, or it cannot run at all.
  "solid-router": {
    cores: [cores.solid],
    pinned: { "solid-js": "1.9.5", "@solidjs/router": "0.15.3" },
    unpinned: { "@solidjs/router": "0.15.3" },
    floating: ["solid-js"],
    // The router makes a `URL` for each location. The VM has none, so the bundle runs under Node.
    runtime: "node",
    buildOptions: { banner: { js: solidRouterBanner } },
    source: `
      import { MemoryRouter, Route, createMemoryHistory, useLocation, useParams } from "@solidjs/router";
      import { createComponent, createEffect, createRoot } from "solid-js";
      const history = createMemoryHistory();
      history.set({ value: "/users/7" });
      const seen = [];
      function User() {
        const params = useParams();
        const location = useLocation();
        // An effect of the app's solid-js tracks the params and the location, which are
        // signals of the router's solid-js.
        createEffect(() => seen.push(\`\${params.id}@\${location.pathname}\`));
        return null;
      }
      createRoot(() => {
        const view = createComponent(MemoryRouter, {
          history,
          get children() {
            return createComponent(Route, { path: "/users/:id", component: User });
          },
        });
        // The router renders its routes when the view is read.
        const read = (value) => (typeof value === "function" ? read(value()) : value);
        read(view);
      });
      globalThis.smokeResult = (async () => {
        history.set({ value: "/users/9" });
        // The router changes the location in a transition.
        await new Promise((resolve) => setTimeout(resolve, 20));
        return seen;
      })();
    `,
    expected: ["7@/users/7", "9@/users/9"],
    byCase: Object.fromEntries(
      providerKeys.map((provider) => [
        `unpinned-${provider}`,
        {
          twoCopies: true,
          requiredWarnings: [twoSolidVersionsReport],
          forbiddenWarnings: duplicateReports.filter(
            (report) => !report.test("Two versions of one package are in the bundle"),
          ),
          pluginLimitation: secondSolidCopy,
        },
      ]),
    ),
    controls: providerKeys.map((provider) => ({
      variant: "unpinned",
      provider,
      suffix: "pin-from-report-control",
      // The report names the newest release of Solid 1 on esm.sh and UNPKG, which this range
      // selects, and on jsDelivr the release that jsDelivr's build of the router names.
      extraVersions: { "solid-js": provider === "jsdelivr-auto" ? "1.9.4" : "^1.9.0" },
    })),
  },

  // `@lit/context` and `@lit/task` are controllers of a host. The hosts here are plain
  // objects, so the probe needs no DOM. Each Lit package registers its version one time on the
  // global object for each copy of it.
  "lit-context-task": {
    cores: [cores.litHtml, cores.litReactiveElement],
    pinned: {
      lit: "3.3.0",
      "lit-html": "3.3.0",
      "lit-element": "4.2.0",
      "@lit/reactive-element": "2.1.0",
      "@lit/context": "1.1.5",
      "@lit/task": "1.0.2",
    },
    unpinned: {},
    floating: [
      "lit",
      "lit-html",
      "lit-element",
      "@lit/reactive-element",
      "@lit/context",
      "@lit/task",
    ],
    buildOptions: { banner: { js: `${consoleBanner} ${abortBanner} ${litBanner}` } },
    source: `
      import { ContextConsumer, ContextProvider, createContext } from "@lit/context";
      import { notEqual } from "@lit/reactive-element";
      import { Task, TaskStatus } from "@lit/task";
      import { LitElement, html } from "lit";
      import { html as coreHtml } from "lit-html";
      class Host {
        listeners = new Map();
        updates = 0;
        addController() {}
        removeController() {}
        requestUpdate() {
          this.updates++;
        }
        get updateComplete() {
          return Promise.resolve(true);
        }
        addEventListener(type, listener) {
          this.listeners.set(type, listener);
        }
        removeEventListener() {}
        dispatchEvent(event) {
          this.parent?.listeners.get(event.type)?.(event);
          return true;
        }
      }
      class ProbeElement extends LitElement {
        static properties = { count: { type: Number } };
      }
      const theme = createContext("theme");
      const providerHost = new Host();
      const consumerHost = new Host();
      consumerHost.parent = providerHost;
      const provider = new ContextProvider(providerHost, { context: theme, initialValue: "teal" });
      const consumer = new ContextConsumer(consumerHost, { context: theme, subscribe: true });
      consumer.hostConnected();
      const first = consumer.value;
      provider.setValue("navy");
      const task = new Task(consumerHost, { task: async ([factor]) => factor * 2, args: () => [21], autoRun: false });
      globalThis.smokeResult = (async () => {
        await task.run();
        return {
          context: [first, consumer.value],
          task: task.value,
          complete: task.status === TaskStatus.COMPLETE,
          rendered: task.render({ complete: (value) => \`done \${value}\` }),
          attributes: ProbeElement.observedAttributes,
          strings: [...html\`<b>\${1}</b>\`.strings],
          sameHtml: html === coreHtml,
          changed: [notEqual(1, 2), notEqual(NaN, NaN)],
          copies: [
            globalThis.litHtmlVersions.length,
            globalThis.reactiveElementVersions.length,
            globalThis.litElementVersions.length,
          ],
          messages: globalThis.consoleMessages,
        };
      })();
    `,
    expected: {
      context: ["teal", "navy"],
      task: 42,
      complete: true,
      rendered: "done 42",
      attributes: ["count"],
      strings: ["<b>", "</b>"],
      sameHtml: true,
      changed: [true, false],
      copies: [1, 1, 1],
      messages: [],
    },
  },

  // An editor state takes extensions of @codemirror/language and @codemirror/lang-json. With
  // two copies of @codemirror/state it throws "Unrecognized extension value in extension set".
  "codemirror-state-language": {
    cores: [cores.codemirrorState, cores.lezerCommon],
    pinned: {
      "@codemirror/state": "6.5.2",
      "@codemirror/language": "6.11.0",
      "@codemirror/view": "6.36.8",
      "@codemirror/lang-json": "6.0.1",
      "@lezer/common": "1.2.3",
      "@lezer/highlight": "1.2.1",
      "@lezer/lr": "1.4.2",
      "@lezer/json": "1.0.3",
    },
    unpinned: {},
    floating: ["@codemirror/state", "@codemirror/language", "@codemirror/view", "@lezer/common"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { json, jsonLanguage } from "@codemirror/lang-json";
      import { ensureSyntaxTree, getIndentUnit, indentUnit, language } from "@codemirror/language";
      import { Compartment, EditorState } from "@codemirror/state";
      import { NodeProp, Tree } from "@lezer/common";
      const tabSize = new Compartment();
      const state = EditorState.create({
        doc: '{"a": [1, 2]}',
        extensions: [json(), indentUnit.of("    "), tabSize.of(EditorState.tabSize.of(8))],
      });
      const tree = ensureSyntaxTree(state, state.doc.length, 1000);
      const names = [];
      tree.iterate({
        enter(node) {
          names.push(node.name);
        },
      });
      const next = state.update({
        changes: { from: 1, insert: '"b": true, ' },
        effects: tabSize.reconfigure(EditorState.tabSize.of(2)),
      }).state;
      globalThis.smokeResult = {
        names,
        ownTree: tree instanceof Tree,
        closedBy: tree.topNode.firstChild.firstChild.type.prop(NodeProp.closedBy),
        language: state.facet(language) === jsonLanguage,
        unit: getIndentUnit(state),
        doc: next.doc.toString(),
        tabSizes: [state.tabSize, next.tabSize],
        messages: globalThis.consoleMessages,
      };
    `,
    expected: {
      names: [
        "JsonText",
        "Object",
        "{",
        "Property",
        "PropertyName",
        ":",
        "Array",
        "[",
        "Number",
        ",",
        "Number",
        "]",
        "}",
      ],
      ownTree: true,
      closedBy: ["}"],
      language: true,
      unit: 4,
      doc: '{"b": true, "a": [1, 2]}',
      tabSizes: [8, 2],
      messages: [],
    },
  },

  // A slice of the app's own prosemirror-model goes through a step of prosemirror-transform
  // into a transaction of prosemirror-state. Each package checks its arguments with `instanceof`.
  prosemirror: {
    cores: [cores.prosemirrorModel],
    pinned: {
      "prosemirror-model": "1.25.1",
      "prosemirror-state": "1.4.3",
      "prosemirror-transform": "1.10.4",
      "prosemirror-schema-basic": "1.2.4",
      "prosemirror-commands": "1.7.1",
    },
    unpinned: {},
    floating: [
      "prosemirror-model",
      "prosemirror-state",
      "prosemirror-transform",
      "prosemirror-schema-basic",
      "prosemirror-commands",
    ],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { toggleMark } from "prosemirror-commands";
      import { Fragment, Node, Slice } from "prosemirror-model";
      import { schema } from "prosemirror-schema-basic";
      import { EditorState, TextSelection } from "prosemirror-state";
      import { ReplaceStep, Transform } from "prosemirror-transform";
      const paragraph = schema.node("paragraph", null, [schema.text("Hello")]);
      let state = EditorState.create({ schema, doc: schema.node("doc", null, [paragraph]) });
      const slice = new Slice(Fragment.from(schema.text(" world")), 0, 0);
      let transaction = state.tr.step(new ReplaceStep(6, 6, slice));
      transaction = transaction.setSelection(TextSelection.create(transaction.doc, 1, 6));
      state = state.apply(transaction);
      toggleMark(schema.marks.strong)(state, (next) => {
        state = state.apply(next);
      });
      globalThis.smokeResult = {
        text: state.doc.textContent,
        json: state.doc.toJSON(),
        ownNode: state.doc instanceof Node,
        ownTransform: transaction instanceof Transform,
        selection: state.selection.toJSON(),
      };
    `,
    expected: {
      text: "Hello world",
      json: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", marks: [{ type: "strong" }], text: "Hello" },
              { type: "text", text: " world" },
            ],
          },
        ],
      },
      ownNode: true,
      ownTransform: true,
      selection: { type: "text", anchor: 1, head: 6 },
    },
  },

  // Two documents sync through the messages of y-protocols. Yjs logs an error when it is
  // imported a second time, and the types of one copy are not the types of the other.
  "yjs-protocols": {
    cores: [cores.yjs],
    pinned: { yjs: "13.6.27", "y-protocols": "1.0.6", lib0: "0.2.108" },
    unpinned: {},
    floating: ["yjs", "y-protocols", "lib0"],
    buildOptions: { banner: { js: yjsBanner } },
    source: `
      import * as decoding from "lib0/decoding";
      import * as encoding from "lib0/encoding";
      import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
      import * as sync from "y-protocols/sync";
      import * as Y from "yjs";
      // The receiver sends its state vector, the sender answers with what the receiver misses.
      function exchange(sender, receiver) {
        const request = encoding.createEncoder();
        sync.writeSyncStep1(request, receiver);
        const reply = encoding.createEncoder();
        sync.readSyncMessage(decoding.createDecoder(encoding.toUint8Array(request)), reply, sender, "probe");
        sync.readSyncMessage(decoding.createDecoder(encoding.toUint8Array(reply)), encoding.createEncoder(), receiver, "probe");
      }
      const first = new Y.Doc();
      const second = new Y.Doc();
      first.getText("body").insert(0, "Hello");
      first.getMap("meta").set("count", 2);
      exchange(first, second);
      second.getText("body").insert(5, " world");
      exchange(second, first);
      const firstAwareness = new Awareness(first);
      const secondAwareness = new Awareness(second);
      firstAwareness.setLocalState({ name: "Ada" });
      applyAwarenessUpdate(secondAwareness, encodeAwarenessUpdate(firstAwareness, [first.clientID]), "probe");
      const peer = secondAwareness.getStates().get(first.clientID);
      firstAwareness.destroy();
      secondAwareness.destroy();
      globalThis.smokeResult = {
        text: first.getText("body").toString(),
        count: second.getMap("meta").get("count"),
        ownType: second.getText("body") instanceof Y.Text,
        peer,
        messages: globalThis.consoleMessages,
      };
    `,
    expected: {
      text: "Hello world",
      count: 2,
      ownType: true,
      peer: { name: "Ada" },
      messages: [],
    },
  },

  // Tiptap makes a schema from its extensions with the model that `@tiptap/pm` exports again.
  // The app applies a slice of its own prosemirror-model to a state of that schema.
  "tiptap-core": {
    cores: [cores.prosemirrorModel],
    pinned: {
      "@tiptap/core": "2.12.0",
      "@tiptap/pm": "2.12.0",
      "@tiptap/extension-document": "2.12.0",
      "@tiptap/extension-paragraph": "2.12.0",
      "@tiptap/extension-text": "2.12.0",
      "@tiptap/extension-bold": "2.12.0",
      "prosemirror-model": "1.25.1",
      "prosemirror-state": "1.4.3",
      "prosemirror-transform": "1.10.4",
    },
    unpinned: {},
    floating: [
      "@tiptap/core",
      "@tiptap/pm",
      "prosemirror-model",
      "prosemirror-state",
      "prosemirror-transform",
    ],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { generateText, getSchema } from "@tiptap/core";
      import { Bold } from "@tiptap/extension-bold";
      import { Document } from "@tiptap/extension-document";
      import { Paragraph } from "@tiptap/extension-paragraph";
      import { Text } from "@tiptap/extension-text";
      import { Schema } from "@tiptap/pm/model";
      import { EditorState } from "@tiptap/pm/state";
      import { Fragment, Node, Slice } from "prosemirror-model";
      const extensions = [Document, Paragraph, Text, Bold];
      const schema = getSchema(extensions);
      const text = { type: "text", text: "Hello", marks: [{ type: "bold" }] };
      const doc = schema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [text] }] });
      let state = EditorState.create({ schema, doc });
      const slice = new Slice(Fragment.from(schema.text(" world")), 0, 0);
      state = state.apply(state.tr.replace(6, 6, slice));
      globalThis.smokeResult = {
        nodes: Object.keys(schema.nodes),
        marks: Object.keys(schema.marks),
        text: state.doc.textContent,
        generated: generateText(state.doc.toJSON(), extensions),
        ownSchema: schema instanceof Schema,
        ownNode: state.doc instanceof Node,
      };
    `,
    expected: {
      nodes: ["paragraph", "doc", "text"],
      marks: ["bold"],
      text: "Hello world",
      generated: "Hello world",
      ownSchema: true,
      ownNode: true,
    },
  },

  // redux-observable gives an epic the action stream as an observable of its rxjs. The app
  // checks it against the class of its own import and pipes it through its own operators.
  "rxjs-redux-observable": {
    cores: [cores.redux],
    pinned: { rxjs: "7.8.2", "redux-observable": "3.0.0-rc.2", redux: "5.0.1", tslib: "2.8.1" },
    unpinned: {},
    floating: ["rxjs", "redux-observable", "redux"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { applyMiddleware, legacy_createStore } from "redux";
      import { combineEpics, createEpicMiddleware, ofType } from "redux-observable";
      import { Observable, map } from "rxjs";
      import { filter } from "rxjs/operators";
      let ownStreams;
      const pingEpic = (action$, state$) => {
        ownStreams = action$ instanceof Observable && state$ instanceof Observable;
        return action$.pipe(
          ofType("PING"),
          filter((action) => action.payload > 0),
          map((action) => ({ type: "PONG", payload: action.payload * 2 })),
        );
      };
      const reducer = (state = [], action) => (action.type === "PONG" ? [...state, action.payload] : state);
      const epicMiddleware = createEpicMiddleware();
      const store = legacy_createStore(reducer, applyMiddleware(epicMiddleware));
      epicMiddleware.run(combineEpics(pingEpic));
      store.dispatch({ type: "PING", payload: 4 });
      store.dispatch({ type: "PING", payload: 0 });
      store.dispatch({ type: "PING", payload: 5 });
      globalThis.smokeResult = { state: store.getState(), ownStreams, messages: globalThis.consoleMessages };
    `,
    expected: { state: [8, 10], ownStreams: true, messages: [] },
    byProvider: {
      "unpkg-raw": { uniqueInputs: [/\/rxjs@[^/]+\/dist\/\w+\/internal\/Observable\.js$/u] },
    },
  },

  // The app loads the MapSet plugin and turns freezing off in its own import of Immer. The
  // reducers of the toolkit run in the toolkit's Immer, which must be the same copy.
  "immer-redux-toolkit": {
    cores: [cores.immer, cores.redux],
    pinned: {
      "@reduxjs/toolkit": "2.8.2",
      immer: "10.1.1",
      redux: "5.0.1",
      "redux-thunk": "3.1.0",
      reselect: "5.1.1",
    },
    unpinned: {},
    floating: ["@reduxjs/toolkit", "immer", "redux"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      import { configureStore, createNextState, createSlice, current as toolkitCurrent } from "@reduxjs/toolkit";
      import { current, enableMapSet, isDraft, produce, setAutoFreeze } from "immer";
      enableMapSet();
      setAutoFreeze(false);
      const seen = createSlice({
        name: "seen",
        initialState: { ids: new Set(), log: [] },
        reducers: {
          visited(state, action) {
            state.ids.add(action.payload);
            state.log.push([isDraft(state), current(state).ids.size]);
          },
        },
      });
      const store = configureStore({
        reducer: seen.reducer,
        middleware: (getDefaultMiddleware) => getDefaultMiddleware({ serializableCheck: false, immutableCheck: false }),
      });
      store.dispatch(seen.actions.visited(7));
      store.dispatch(seen.actions.visited(9));
      globalThis.smokeResult = {
        ids: [...store.getState().ids],
        log: store.getState().log,
        frozen: Object.isFrozen(store.getState()),
        sameProduce: produce === createNextState,
        sameCurrent: current === toolkitCurrent,
        messages: globalThis.consoleMessages,
      };
    `,
    expected: {
      ids: [7, 9],
      log: [
        [true, 1],
        [true, 2],
      ],
      frozen: false,
      sameProduce: true,
      sameCurrent: true,
      messages: [],
    },
  },

  // The resolver validates with the Zod that it imports, a schema of the Zod that the app
  // imports, and it gives the errors to react-hook-form.
  "zod-hookform-resolvers": {
    cores: [cores.react],
    pinned: {
      ...react,
      "react-hook-form": "7.56.4",
      "@hookform/resolvers": "5.0.1",
      zod: "3.24.4",
    },
    unpinned: {},
    floating: ["react", "react-dom", "react-hook-form", "@hookform/resolvers", "zod"],
    buildOptions: { banner: { js: consoleBanner } },
    source: `
      ${reactServer}
      import { zodResolver } from "@hookform/resolvers/zod";
      import { useForm } from "react-hook-form";
      import { z } from "zod";
      const schema = z.object({ name: z.string().min(2), age: z.coerce.number().int() });
      const resolver = zodResolver(schema);
      function Form() {
        const { getValues, register } = useForm({ resolver, defaultValues: { name: "Ada", age: 36 } });
        const { name } = register("name");
        return createElement("input", { name, defaultValue: getValues("name") });
      }
      globalThis.smokeResult = (async () => {
        const options = { fields: {}, shouldUseNativeValidation: false };
        const valid = await resolver({ name: "Ada", age: "36" }, undefined, options);
        const invalid = await resolver({ name: "A", age: "x" }, undefined, options);
        return {
          values: valid.values,
          errors: valid.errors,
          fields: Object.keys(invalid.errors).sort(),
          types: [invalid.errors.age.type, invalid.errors.name.type],
          html: renderToString(createElement(Form)),
          messages: globalThis.consoleMessages,
        };
      })();
    `,
    expected: {
      values: { name: "Ada", age: 36 },
      errors: {},
      fields: ["age", "name"],
      types: ["invalid_type", "too_small"],
      html: '<input name="name" value="Ada"/>',
      messages: [],
    },
  },

  "graphql-tools-schema": {
    cores: [cores.graphqlSchema],
    pinned: graphqlVersions,
    unpinned: {},
    floating: ["graphql", "@graphql-tools/schema", "graphql-tag"],
    // The executor of graphql 17 makes an AbortController for each operation.
    buildOptions: { banner: { js: `${consoleBanner} ${abortBanner}` } },
    source: graphqlSource,
    expected: graphqlResult,
  },
};

// A Node build loads published files on each CDN, so each case of these has the same module
// graph as a local install. The output is CommonJS.
const nodeEcosystems = {
  // The server build of `solid-js/web` keeps the render context in the `solid-js` that it
  // imports. `createUniqueId` of the app's `solid-js` reads that context.
  "node-solid-server": {
    cores: [cores.solidServer],
    pinned: { "solid-js": "1.9.5", seroval: "1.3.0", "seroval-plugins": "1.3.0" },
    unpinned: { "solid-js": "1.9.5" },
    floating: ["seroval", "seroval-plugins"],
    source: `
      import { createComponent, createContext, createMemo, createSignal, createUniqueId, useContext } from "solid-js";
      import { createStore } from "solid-js/store";
      import { escape, isServer, renderToString, ssr } from "solid-js/web";
      const Theme = createContext("none");
      let uniqueId;
      function Probe() {
        const [state] = createStore({ step: 3 });
        const [count] = createSignal(2);
        const total = createMemo(() => count() * state.step);
        uniqueId = createUniqueId();
        return ssr(["<b>", "</b>"], escape(\`\${useContext(Theme)}:\${total()}\`));
      }
      const html = renderToString(() =>
        createComponent(Theme.Provider, {
          value: "teal",
          get children() {
            return createComponent(Probe, {});
          },
        }),
      );
      globalThis.smokeResult = { html, server: isServer, uniqueId: typeof uniqueId };
    `,
    expected: { html: "<b>teal:6</b>", server: true, uniqueId: "string" },
  },

  "node-graphql-tools-schema": {
    cores: [cores.graphqlSchema],
    pinned: graphqlVersions,
    unpinned: {},
    floating: ["graphql", "@graphql-tools/schema", "graphql-tag"],
    source: graphqlSource,
    expected: graphqlResult,
  },

  // The format keywords of ajv-formats make code with the code generator of the Ajv that the
  // plugin imports. The app's Ajv accepts only code of its own generator.
  "node-ajv-formats": {
    cores: [cores.ajvCode],
    pinned: { ajv: "8.17.1", "ajv-formats": "3.0.1" },
    unpinned: {},
    floating: ["ajv", "ajv-formats"],
    source: `
      import Ajv from "ajv";
      import addFormats from "ajv-formats";
      const ajv = new Ajv({ allErrors: true });
      addFormats(ajv, { formats: ["date", "email"], keywords: true });
      const validate = ajv.compile({
        type: "object",
        properties: {
          day: { type: "string", format: "date", formatMinimum: "2024-01-01" },
          mail: { type: "string", format: "email" },
        },
        required: ["day"],
      });
      const valid = validate({ day: "2024-06-01", mail: "ada@example.com" });
      const early = validate({ day: "2023-12-31" });
      const earlyKeywords = validate.errors.map((error) => error.keyword);
      const wrong = validate({ day: "tomorrow", mail: "no" });
      const wrongKeywords = validate.errors.map((error) => error.keyword);
      globalThis.smokeResult = { valid, early, earlyKeywords, wrong, wrongKeywords };
    `,
    expected: {
      valid: true,
      early: false,
      earlyKeywords: ["formatMinimum"],
      wrong: false,
      wrongKeywords: ["format", "format"],
    },
  },

  // unified gives each plugin the file that it made. The app checks that file against the
  // class of its own import of vfile.
  "node-unified-remark": {
    cores: [cores.vfile],
    pinned: {
      unified: "11.0.5",
      "remark-parse": "11.0.0",
      "remark-stringify": "11.0.0",
      "remark-gfm": "4.0.1",
      vfile: "6.0.3",
    },
    unpinned: {},
    floating: ["unified", "remark-parse", "remark-stringify", "remark-gfm", "vfile"],
    source: `
      import remarkGfm from "remark-gfm";
      import remarkParse from "remark-parse";
      import remarkStringify from "remark-stringify";
      import { unified } from "unified";
      import { VFile } from "vfile";
      const markdown = "Title\\n=====\\n\\n* [x] ~~done~~\\n\\n| a | b |\\n|---|---|\\n| 1 | 2 |\\n";
      const types = [];
      const collectTypes = () => (tree) => {
        const visit = (node) => {
          types.push(node.type);
          node.children?.forEach(visit);
        };
        visit(tree);
      };
      const processor = unified()
        .use(remarkParse)
        .use(remarkGfm)
        .use(collectTypes)
        .use(remarkStringify, { bullet: "-" });
      const file = processor.processSync(markdown);
      globalThis.smokeResult = {
        output: String(file),
        ownFile: file instanceof VFile,
        types: [...new Set(types)],
      };
    `,
    expected: {
      output: "# Title\n\n- [x] ~~done~~\n\n| a | b |\n| - | - |\n| 1 | 2 |\n",
      ownFile: true,
      types: [
        "root",
        "heading",
        "text",
        "list",
        "listItem",
        "paragraph",
        "delete",
        "table",
        "tableRow",
        "tableCell",
      ],
    },
  },

  // postcss-js makes nodes with the PostCSS that it imports. The app checks them against the
  // class of its own import, and processes them with a plugin.
  "node-postcss-plugins": {
    cores: [cores.postcssNode],
    pinned: { postcss: "8.5.3", "postcss-js": "4.0.1", "postcss-nested": "7.0.2" },
    unpinned: {},
    floating: ["postcss", "postcss-js", "postcss-nested"],
    source: `
      import postcss, { Root } from "postcss";
      import postcssJs from "postcss-js";
      import nested from "postcss-nested";
      const root = postcssJs.parse({ ".card": { color: "red", "&:hover": { color: "blue" } } });
      const result = postcss([nested]).process(root, { from: undefined });
      globalThis.smokeResult = {
        css: result.css,
        ownRoot: root instanceof Root,
        objectified: postcssJs.objectify(postcss.parse(".a { margin-top: 1px }")),
      };
    `,
    expected: {
      css: ".card {\n    color: red;\n}\n.card:hover {\n    color: blue;\n}",
      ownRoot: true,
      objectified: { ".a": { marginTop: "1px" } },
    },
  },
};

// A module ID or a request that names a package and no version means the tag `latest`. The
// plugin gives each package request an exact version, so no such URL may remain. esm.sh serves
// its substitutes for Node builtins under `/node/`.
const unversionedPackageUrls = [
  /^https:\/\/esm\.sh\/(?!node\/)\*?(?:@[^/@?]+\/)?[^/@?]+(?:[/?]|$)/u,
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/(?:@[^/@?]+\/)?[^/@?]+(?:[/?]|$)/u,
  /^https:\/\/unpkg\.com\/(?:@[^/@?]+\/)?[^/@?]+(?:[/?]|$)/u,
];

/**
 * Makes one case of an ecosystem. `overrides` replaces fields of the case, with these exceptions:
 * - `extraVersions` adds pins to the pins of the variant.
 * - `uniqueInputs` and `excludedInputs` add patterns to the patterns of the ecosystem.
 * - `twoCopies: true` drops the assertion of one copy of each core, for a case that asserts
 *   the report of the second copy.
 * - `coreInputs` replaces the patterns of the cores, for a case that loads a core in another
 *   mode than the provider's own.
 * - `importUrls` maps an import specifier of the source to a URL that the case imports in its
 *   place, for a control that imports the CDN's own URLs. Such a URL can name a range, so
 *   `floating` then lists only the packages that the case still imports by name.
 */
function ecosystemCase(name, ecosystem, node, variant, provider, overrides = {}, suffix = "") {
  const { cores: coreModules, pinned, unpinned, floating, ...fixture } = ecosystem;
  const { extraVersions, twoCopies, coreInputs, importUrls = {}, ...rest } = overrides;
  const {
    uniqueInputs = [],
    excludedInputs = [],
    floating: floatingPackages = floating,
    ...fields
  } = rest;
  const source = Object.entries(importUrls).reduce(
    (text, [specifier, url]) => text.replaceAll(`from "${specifier}"`, `from "${url}"`),
    fixture.source,
  );
  // UNPKG and each Node build load published files.
  const shape = node || provider === "unpkg-raw" ? "published" : provider;
  const versions = { ...(variant === "pinned" ? pinned : unpinned), ...extraVersions };
  return {
    id: `ecosystem-${name}-${variant}-${provider}${suffix}`,
    provider,
    ...(node ? { platform: "node", format: "cjs" } : {}),
    ...fixture,
    source,
    versions,
    forbiddenWarnings: duplicateReports,
    forbiddenRequests: unversionedPackageUrls,
    ...fields,
    uniqueInputs: [
      ...(twoCopies ? [] : (coreInputs ?? coreModules.map((core) => core[shape]))),
      ...uniqueInputs,
    ],
    excludedInputs: [
      ...otherVersionsOf(versions),
      ...(variant === "unpinned" ? floatingPackages.map(floatingVersionsOf) : []),
      ...unversionedPackageUrls,
      ...excludedInputs,
    ],
  };
}

/**
 * Makes the cases of one ecosystem: both variants on each provider, then its controls.
 * `byProvider` and `byCase` hold overrides for the cases of one provider and for one case, and
 * a control is one more case with a suffix and overrides of its own.
 */
function casesOfEcosystem([name, { byProvider, byCase, controls = [], ...ecosystem }], node) {
  const matrix = ["pinned", "unpinned"].flatMap((variant) =>
    providerKeys.map((provider) =>
      ecosystemCase(name, ecosystem, node, variant, provider, {
        ...byProvider?.[provider],
        ...byCase?.[`${variant}-${provider}`],
      }),
    ),
  );
  const controlCases = controls.map(({ variant, provider, suffix, ...overrides }) =>
    ecosystemCase(name, ecosystem, node, variant, provider, overrides, `-${suffix}`),
  );
  return [...matrix, ...controlCases];
}

/** Runs groups of packages that must share one instance of a core package, with every package pinned and with nothing pinned. */
export const ecosystemCases = [
  ...Object.entries(ecosystems).flatMap((entry) => casesOfEcosystem(entry, false)),
  ...Object.entries(nodeEcosystems).flatMap((entry) => casesOfEcosystem(entry, true)),
];
