import {
  jsdelivr,
  preactResult,
  preactSource,
  reactResult,
  reactSource,
  signalsResult,
  signalsSource,
  signalsVersion,
  vueResult,
  vueSource,
  vueVersions,
} from "./case-fixtures.mjs";

// Each pattern matches the module that holds a package's state, in every provider's URL shape:
// the jsDelivr package root, a file-specific entry, or an esm.sh build file.
const preactCore =
  /\/preact@[^/]+\/(?:\+esm|(?:[\w-]+\/)+preact\.(?:module\.js|mjs)(?:\/\+esm)?)$/u;
const reactCore = /\/react@[^/]+\/(?:\+esm|index\.js|(?:[\w-]+\/)+react\.mjs)$/u;
const vueReactivityCore =
  /\/@vue\/reactivity@[^/]+\/(?:\+esm|(?:[\w-]+\/)+reactivity\.(?:esm-bundler\.js|mjs))$/u;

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

// jsDelivr's build imports /npm/@preact/signals-core@1.8.0/+esm; raw UNPKG uses the same version.
const signalsCoreVersion = "1.8.0";
// jsDelivr's build imports /npm/preact@10.25.4/+esm and /npm/preact@10.25.4/hooks/+esm.
const signalsJsdelivrPreact = "10.25.4";
// esm.sh's build imports /preact@10.x?target=es2022 and /preact@10.x/hooks?target=es2022. Only the
// same range is sure to resolve to the same version, so the app's pin is that range.
const signalsEsmPreact = "10.x";

// React hooks read a dispatcher that the renderer sets on its own React copy.
const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };

const reactRoot = /\/react@19\.1\.0\/\+esm$/u;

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
