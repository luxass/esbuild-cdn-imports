// Cases for a require() of a shared package. A browser build gets a CDN build for an `import`
// on jsDelivr and on esm.sh. Published CommonJS files call require(), and a require() loads
// published files. For a shared package that would be a second copy beside the build, so the
// require() gets a CommonJS view of the build: a small module that hands on what a CommonJS
// file expects.
//
// A package is shared when a file of the app imports it, when the project's `package.json`
// declares it, when a published package in the bundle declares it as a peer dependency, or
// when `versions` pins it.
//
// Each case proves one instance two times. By behaviour: a hook reads state that only its own
// copy of React or Preact has. And by `uniqueInputs`: one module holds the package.

const viewProviders = ["jsdelivr-auto", "esm"];

const duplicateReports = [
  /^Two versions of one package are in the bundle/u,
  /^Two modes of one package are in the bundle/u,
  /^Two builds of one package are in the bundle/u,
];

function escapePattern(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

/**
 * The module that holds the state of a package's entry or subpath, as a CDN build. jsDelivr
 * keeps it in the `+esm` build, and esm.sh in a build file. `file` is the name of that build
 * file when it is not the package name, as `compat` for `preact/compat`.
 */
function buildOf(provider, name, { version = "[^/]+", subpath = "", file = name } = {}) {
  const id = `(?<!/@[\\w.-]+)/${escapePattern(name)}@${version}`;
  return provider === "esm"
    ? new RegExp(`${id}/es2022/${escapePattern(file)}\\.mjs$`, "u")
    : new RegExp(`${id}${escapePattern(subpath)}/\\+esm$`, "u");
}

/** A published JavaScript file of a package, on either CDN: any path that is no build. */
function publishedFileOf(name) {
  return new RegExp(
    `(?<!/@[\\w.-]+)/${escapePattern(name)}@[^/]+/(?!es2022/)(?!.*\\+esm$)[^?]*\\.c?js(?:\\?raw=true)?$`,
    "u",
  );
}

/** A request for a published JavaScript file or the `package.json` of a package. */
function publishedRequestOf(name) {
  return new RegExp(
    `(?<!/@[\\w.-]+)/${escapePattern(name)}@[^/]+/(?:package\\.json|(?!es2022/)(?!.*\\+esm$)[^?]*\\.c?js(?:\\?raw=true)?)$`,
    "u",
  );
}

/** A request for a CDN build of a package, on either CDN. */
function buildRequestOf(name) {
  return new RegExp(
    `(?<!/@[\\w.-]+)/${escapePattern(name)}@[^/]+(?:(?:/[^?]*)?/\\+esm|(?:/[^?]*)?\\?target=|/es2022/)`,
    "u",
  );
}

const published = { mode: "published" };

// React hooks read a dispatcher that the renderer sets on its own React copy, so this render
// fails with `Cannot read properties of null (reading 'useState')` when the app and the
// renderer load two copies.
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

// The published files of `react-dom` are CommonJS and call require("react"). The renderer
// declares React as a peer dependency, and the app imports React, so React is shared. Before
// the view, this set-up gave two copies of React and a hook that failed.
const reactDomPublishedCases = viewProviders.flatMap((provider) => [
  {
    id: `shared-require-react-dom-published-${provider}`,
    provider,
    pluginOptions: { packages: { "react-dom": published } },
    source: reactHooksSource,
    versions: { react: "19.1.0", "react-dom": "19.1.0" },
    expected: reactHooksResult,
    inputs: [/\/react-dom@19\.1\.0\/server\.browser\.js(?:\?raw=true)?$/u],
    uniqueInputs: [buildOf(provider, "react", { version: "19\\.1\\.0" })],
    excludedInputs: [publishedFileOf("react"), buildRequestOf("react-dom")],
    forbiddenRequests: [publishedRequestOf("react")],
    forbiddenWarnings: duplicateReports,
  },
  // Nothing is pinned. The peer range of the renderer shares the version that the app's own
  // import got for `latest`.
  {
    id: `shared-require-react-dom-published-unpinned-${provider}`,
    provider,
    pluginOptions: { packages: { "react-dom": published } },
    source: reactHooksSource,
    expected: reactHooksResult,
    inputs: [/\/react-dom@[^/]+\/server\.browser\.js(?:\?raw=true)?$/u],
    uniqueInputs: [buildOf(provider, "react")],
    excludedInputs: [publishedFileOf("react")],
    forbiddenWarnings: duplicateReports,
  },
]);

// `use-sync-external-store` publishes CommonJS only, and declares React as a peer dependency.
// Its shim calls React.useSyncExternalStore, which reads the dispatcher of its own React copy.
const externalStoreCases = viewProviders.map((provider) => ({
  id: `shared-require-use-sync-external-store-published-${provider}`,
  provider,
  pluginOptions: { packages: { "use-sync-external-store": published } },
  source: `
    import { createElement } from "react";
    import { renderToString } from "react-dom/server";
    import { useSyncExternalStore } from "use-sync-external-store/shim";
    const store = { subscribe: () => () => {}, read: () => 42 };
    function App() {
      const value = useSyncExternalStore(store.subscribe, store.read, store.read);
      return createElement("b", null, value);
    }
    globalThis.smokeResult = renderToString(createElement(App));
  `,
  versions: { react: "19.1.0", "react-dom": "19.1.0", "use-sync-external-store": "1.5.0" },
  expected: "<b>42</b>",
  inputs: [/\/use-sync-external-store@1\.5\.0\/shim\/index\.js(?:\?raw=true)?$/u],
  uniqueInputs: [buildOf(provider, "react", { version: "19\\.1\\.0" })],
  excludedInputs: [publishedFileOf("react")],
  forbiddenRequests: [publishedRequestOf("react")],
  forbiddenWarnings: duplicateReports,
}));

// `react-shallow-renderer` publishes CommonJS only. It declares React as a peer dependency and
// `react-is` as a regular one. The renderer sets its own dispatcher on the internals of the
// React that it requires, and the component's useState reads the dispatcher of the React that
// the app imports. The pin makes `react-is` shared, so its require() gets a view too.
const shallowRendererCases = viewProviders.map((provider) => ({
  id: `shared-require-react-shallow-renderer-published-${provider}`,
  provider,
  pluginOptions: { packages: { "react-shallow-renderer": published } },
  source: `
    import { createElement, useState } from "react";
    import ShallowRenderer from "react-shallow-renderer";
    function App() {
      const [count] = useState(42);
      return createElement("b", null, count);
    }
    const output = new ShallowRenderer().render(createElement(App));
    globalThis.smokeResult = { type: output.type, children: output.props.children };
  `,
  versions: { react: "18.3.1", "react-is": "18.3.1", "react-shallow-renderer": "16.15.0" },
  expected: { type: "b", children: 42 },
  inputs: [/\/react-shallow-renderer@16\.15\.0\/cjs\/react-shallow-renderer\.js(?:\?raw=true)?$/u],
  uniqueInputs: [
    buildOf(provider, "react", { version: "18\\.3\\.1" }),
    buildOf(provider, "react-is", { version: "18\\.3\\.1" }),
  ],
  excludedInputs: [publishedFileOf("react"), publishedFileOf("react-is")],
  forbiddenRequests: [publishedRequestOf("react"), publishedRequestOf("react-is")],
  forbiddenWarnings: duplicateReports,
}));

// `react-test-renderer` publishes CommonJS only, and requires React and `scheduler`. It renders
// in a task of the scheduler. The app schedules its own task behind that one, in the scheduler
// that it imports, and reads the tree there. The renderer reads Node's `global`, so the bundle
// runs under Node.
const testRendererCases = viewProviders.map((provider) => ({
  id: `shared-require-react-test-renderer-scheduler-${provider}`,
  provider,
  format: "cjs",
  runtime: "node",
  pluginOptions: { packages: { "react-test-renderer": published } },
  source: `
    import { createElement, useState } from "react";
    import * as Scheduler from "scheduler";
    import TestRenderer from "react-test-renderer";
    function App() {
      const [count] = useState(42);
      return createElement("b", null, count);
    }
    const root = TestRenderer.create(createElement(App));
    const before = root.toJSON();
    globalThis.smokeResult = new Promise((resolve) => {
      Scheduler.unstable_scheduleCallback(Scheduler.unstable_IdlePriority, () =>
        resolve({ before, after: root.toJSON() }),
      );
    });
  `,
  versions: { react: "19.1.0", scheduler: "0.26.0", "react-test-renderer": "19.1.0" },
  expected: { before: null, after: { type: "b", props: {}, children: ["42"] } },
  inputs: [/\/react-test-renderer@19\.1\.0\/cjs\/react-test-renderer\.production\.js/u],
  uniqueInputs: [
    buildOf(provider, "react", { version: "19\\.1\\.0" }),
    buildOf(provider, "scheduler", { version: "0\\.26\\.0" }),
  ],
  excludedInputs: [publishedFileOf("react"), publishedFileOf("scheduler")],
  forbiddenRequests: [publishedRequestOf("react"), publishedRequestOf("scheduler")],
  forbiddenWarnings: duplicateReports,
}));

// A package that is not shared keeps its published files. The published files of `debug`
// require `ms` as a regular dependency. No file of the app imports `ms`, and nothing pins it.
const notSharedCases = viewProviders.map((provider) => ({
  id: `shared-require-debug-published-ms-not-shared-${provider}`,
  provider,
  pluginOptions: { packages: { debug: published } },
  source: `
    import debug from "debug";
    globalThis.smokeResult = {
      namespace: debug("probe:dummy").namespace,
      humanized: debug.humanize(7_200_000),
    };
  `,
  versions: { debug: "4.4.1" },
  expected: { namespace: "probe:dummy", humanized: "2h" },
  inputs: [/\/debug@4\.4\.1\/src\/browser\.js(?:\?raw=true)?$/u],
  uniqueInputs: [/\/ms@[^/]+\/index\.js(?:\?raw=true)?$/u, /\/ms@/u],
  requiredRequests: [/\/ms@[^/]+\/package\.json$/u, /\/ms@[^/]+\/index\.js(?:\?raw=true)?$/u],
  forbiddenRequests: [buildRequestOf("ms"), buildRequestOf("debug")],
  forbiddenWarnings: duplicateReports,
}));

// The same published file with a pin for `ms`. The pin makes `ms` shared, and an import of it
// gets a build, so the require() gets a view of that build.
const pinMakesSharedCases = viewProviders.map((provider) => ({
  id: `shared-require-debug-published-ms-pinned-${provider}`,
  provider,
  pluginOptions: { packages: { debug: published } },
  source: `
    import debug from "debug";
    globalThis.smokeResult = {
      namespace: debug("probe:dummy").namespace,
      humanized: debug.humanize(7_200_000),
    };
  `,
  versions: { debug: "4.4.1", ms: "2.1.3" },
  expected: { namespace: "probe:dummy", humanized: "2h" },
  uniqueInputs: [buildOf(provider, "ms", { version: "2\\.1\\.3" })],
  excludedInputs: [publishedFileOf("ms")],
  forbiddenRequests: [publishedRequestOf("ms")],
  forbiddenWarnings: duplicateReports,
}));

// The app itself imports and requires one package. Both statements get one module, so the
// imported function is the required one. `ms` is a build with a default function and no other
// export, and the view hands on that function.
const importAndRequireCases = viewProviders.map((provider) => ({
  id: `shared-require-import-and-require-ms-${provider}`,
  provider,
  source: `
    import ms from "ms";
    const required = require("ms");
    globalThis.smokeResult = {
      imported: ms("2h"),
      required: required("2h"),
      same: ms === required,
    };
  `,
  expected: { imported: 7_200_000, required: 7_200_000, same: true },
  uniqueInputs: [buildOf(provider, "ms")],
  excludedInputs: [publishedFileOf("ms")],
  forbiddenWarnings: duplicateReports,
}));

// Users of `preact/compat`. Its build is an ES module with a default object beside named
// exports, and the hooks are names that the default object does not all have. So this view is
// the default object with the other names of the build readable on it.
//
// `@fullcalendar/core/preact` is a published CommonJS file that requires `preact` and
// `preact/compat` and hands their exports on. The app compares them with its own imports.
const fullCalendarCases = viewProviders.map((provider) => ({
  id: `shared-require-fullcalendar-preact-compat-${provider}`,
  provider,
  pluginOptions: { packages: { "@fullcalendar/core": published } },
  source: `
    import { h, options } from "preact";
    import { createPortal } from "preact/compat";
    const viaLibrary = require("@fullcalendar/core/preact");
    globalThis.smokeResult = {
      sameH: viaLibrary.h === h,
      sameOptions: viaLibrary.options === options,
      samePortal: viaLibrary.createPortal === createPortal,
    };
  `,
  // The library declares preact@~10.12.1.
  versions: { preact: "10.12.1", "@fullcalendar/core": "6.1.17" },
  expected: { sameH: true, sameOptions: true, samePortal: true },
  inputs: [/\/@fullcalendar\/core@6\.1\.17\/preact\.cjs(?:\?raw=true)?$/u],
  uniqueInputs: [
    buildOf(provider, "preact", { version: "10\\.12\\.1" }),
    buildOf(provider, "preact", { version: "10\\.12\\.1", subpath: "/compat", file: "compat" }),
  ],
  excludedInputs: [publishedFileOf("preact")],
  forbiddenRequests: [publishedRequestOf("preact")],
  forbiddenWarnings: duplicateReports,
}));

// The app requires `preact/compat` itself and renders with its useState. A hook reads the
// component that its own Preact core is rendering, so a second core fails the render.
const preactCompatCases = viewProviders.map((provider) => ({
  id: `shared-require-app-preact-compat-${provider}`,
  provider,
  source: `
    import { h } from "preact";
    import { render } from "preact-render-to-string";
    const compat = require("preact/compat");
    function App() {
      const [count] = compat.useState(42);
      return h("b", null, count);
    }
    globalThis.smokeResult = {
      html: render(h(App)),
      isValidElement: compat.isValidElement(h("i")),
      // A name that the build exports, and that the default object of the build does not have.
      listsHookOfBuild: Object.keys(compat).includes("useErrorBoundary"),
      hookOfBuild: typeof compat.useErrorBoundary,
    };
  `,
  versions: { preact: "10.26.9", "preact-render-to-string": "6.5.13" },
  expected: {
    html: "<b>42</b>",
    isValidElement: true,
    listsHookOfBuild: true,
    hookOfBuild: "function",
  },
  uniqueInputs: [
    buildOf(provider, "preact", { version: "10\\.26\\.9" }),
    buildOf(provider, "preact", { version: "10\\.26\\.9", subpath: "/compat", file: "compat" }),
  ],
  excludedInputs: [publishedFileOf("preact")],
  forbiddenRequests: [publishedRequestOf("preact")],
  forbiddenWarnings: duplicateReports,
}));

// `wouter-preact` 2 has CommonJS files that require `preact` and `preact/hooks`, and it
// declares Preact as a peer dependency. Its router calls hooks, and `preact-render-to-string`
// renders with the Preact core that its own build names.
const wouterPreactCases = viewProviders.map((provider) => ({
  id: `shared-require-wouter-preact-published-${provider}`,
  provider,
  pluginOptions: { packages: { "wouter-preact": published } },
  source: `
    import { h } from "preact";
    import { render } from "preact-render-to-string";
    const { Route, Router, Switch } = require("wouter-preact");
    const staticLocation = require("wouter-preact/static-location").default;
    const user = h(Route, { path: "/users/:id" }, (params) => h("b", null, params.id));
    const app = h(Router, { hook: staticLocation("/users/42") }, h(Switch, null, user));
    globalThis.smokeResult = render(app);
  `,
  versions: { preact: "10.26.9", "preact-render-to-string": "6.5.13", "wouter-preact": "2.12.1" },
  expected: "<b>42</b>",
  inputs: [/\/wouter-preact@2\.12\.1\/cjs\/index\.js(?:\?raw=true)?$/u],
  uniqueInputs: [
    buildOf(provider, "preact", { version: "10\\.26\\.9" }),
    buildOf(provider, "preact", { version: "10\\.26\\.9", subpath: "/hooks", file: "hooks" }),
  ],
  excludedInputs: [publishedFileOf("preact")],
  forbiddenRequests: [publishedRequestOf("preact")],
  forbiddenWarnings: duplicateReports,
}));

// The export shapes of real builds that the cases above do not have. The app requires each
// package itself, and reads what CommonJS code reads from it.
// - `is-hotkey` is CommonJS that Babel compiled, with `exports.default`. jsDelivr's default is
//   the exports object. esm.sh's default is `exports.default`, a function, beside the names.
// - `clsx` is an ES module with one function as `default` and as `clsx`.
// - `uuid` is an ES module with named exports only.
// - `cookie` is CommonJS that TypeScript compiled, with `__esModule` and no default.
const buildShapeCases = viewProviders.map((provider) => ({
  id: `shared-require-build-shapes-${provider}`,
  provider,
  source: `
    import * as isHotkeyBuild from "is-hotkey";
    import clsxDefault from "clsx";
    import * as uuidBuild from "uuid";
    import * as cookieBuild from "cookie";
    const isHotkey = require("is-hotkey");
    const clsx = require("clsx");
    const uuid = require("uuid");
    const cookie = require("cookie");
    const event = { key: "s", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, which: 83 };
    // The helper that Babel writes for a default import.
    function interopRequireDefault(value) {
      return value && value.__esModule ? value : { default: value };
    }
    globalThis.smokeResult = {
      isHotkey: [
        typeof isHotkey,
        isHotkey.__esModule,
        isHotkey.isHotkey("ctrl+s", event),
        isHotkey.default("ctrl+s", event),
        interopRequireDefault(isHotkey).default("ctrl+s")(event),
        isHotkey.isKeyHotkey === isHotkeyBuild.isKeyHotkey,
      ],
      clsx: [
        typeof clsx,
        clsx("a", { b: true }),
        clsx.clsx("c"),
        clsx.default === clsxDefault,
        interopRequireDefault(clsx).default("d"),
      ],
      uuid: [uuid.__esModule, uuid.validate(uuid.NIL), uuid.v4 === uuidBuild.v4],
      cookie: [cookie.__esModule, cookie.parse("a=1").a, cookie.parse === cookieBuild.parse],
    };
  `,
  versions: { "is-hotkey": "0.2.0", clsx: "2.1.1", uuid: "11.1.0", cookie: "1.0.2" },
  expected: {
    isHotkey: [provider === "esm" ? "function" : "object", true, true, true, true, true],
    clsx: ["function", "a b", "c", true, "d"],
    uuid: [true, true, true],
    cookie: [true, "1", true],
  },
  uniqueInputs: ["is-hotkey", "clsx", "uuid", "cookie"].map((name) => buildOf(provider, name)),
  excludedInputs: ["is-hotkey", "clsx", "uuid", "cookie"].map(publishedFileOf),
  forbiddenRequests: ["is-hotkey", "clsx", "uuid", "cookie"].map(publishedRequestOf),
  forbiddenWarnings: duplicateReports,
}));

/** Proves that a require() of a shared package uses the CDN build that an import gets, and that a package that is not shared keeps its published files. */
export const sharedRequireCases = [
  ...reactDomPublishedCases,
  ...externalStoreCases,
  ...shallowRendererCases,
  ...testRendererCases,
  ...notSharedCases,
  ...pinMakesSharedCases,
  ...importAndRequireCases,
  ...fullCalendarCases,
  ...preactCompatCases,
  ...wouterPreactCases,
  ...buildShapeCases,
];
