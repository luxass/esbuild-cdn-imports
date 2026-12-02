const isNumberFixture = {
  versions: { "is-number": "7.0.0" },
  expected: [true, true, false, false],
  inputs: [/\/is-number@7\.0\.0\/index\.js$/u],
};
const isNumberProbe = `globalThis.smokeResult = [isNumber(4), isNumber(" 4 "), isNumber(" "), isNumber(Infinity)];`;
const isNumberEsmSource = `import isNumber from "is-number";
${isNumberProbe}`;
const isNumberCjsSource = `const isNumber = require("is-number");
${isNumberProbe}`;

const debugFixture = {
  versions: { debug: "4.3.4", ms: "2.1.2", "supports-color": "5.5.0", "has-flag": "3.0.0" },
  expected: [7200000, "2h", true],
  inputs: [
    /\/debug@4\.3\.4\/src\/index\.js$/u,
    /\/ms@2\.1\.2\/index(?:\.js)?$/u,
    /\/supports-color@5\.5\.0(?:\/index\.js)?$/u,
  ],
};
const debugProbe = `debug.enable("test:*");
globalThis.smokeResult = [debug.humanize("2h"), debug.humanize(7200000), debug("test:run").enabled];`;
const debugEsmSource = `import debug from "debug";
${debugProbe}`;
const debugCjsSource = `const debug = require("debug");
${debugProbe}`;

const chalkFixture = {
  versions: {
    chalk: "4.1.2",
    "ansi-styles": "4.3.0",
    "supports-color": "7.2.0",
    "color-convert": "2.0.1",
    "color-name": "1.1.4",
    "has-flag": "4.0.0",
  },
  expected: "\u001b[31mhello\u001b[39m",
  inputs: [/\/chalk@4\.1\.2\/source(?:\/index\.js)?$/u, /\/ansi-styles@4\.3\.0(?:\/index\.js)?$/u],
};
const chalkProbe = `globalThis.smokeResult = new chalk.Instance({ level: 1 }).red("hello");`;
const chalkEsmSource = `import chalk from "chalk";
${chalkProbe}`;
const chalkCjsSource = `const chalk = require("chalk");
${chalkProbe}`;

const mimeTypesFixture = {
  versions: { "mime-types": "2.1.35", "mime-db": "1.52.0" },
  expected: ["image/jpeg", "application/json; charset=utf-8", "html"],
  inputs: [/\/mime-types@2\.1\.35(?:\/index\.js)?$/u, /\/mime-db@1\.52\.0\/db\.json$/u],
};
const mimeTypesProbe = `globalThis.smokeResult = [mimeTypes.lookup("photo.jpeg"), mimeTypes.contentType("json"), mimeTypes.extension("text/html")];`;
const mimeTypesEsmSource = `import mimeTypes from "mime-types";
${mimeTypesProbe}`;
const mimeTypesCjsSource = `const mimeTypes = require("mime-types");
${mimeTypesProbe}`;

// esbuild leaves Node built-ins external, but a Node ESM bundle has no global require.
// The plain ESM cases record that esbuild limitation; these controls show the documented fix.
const nodeEsmCreateRequireBanner = {
  banner: {
    js: `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);`,
  },
};

const lodashGetFixture = {
  versions: { lodash: "4.17.21" },
  expected: [42, "fallback"],
  inputs: [/\/lodash@4\.17\.21\/get(?:\.js)?$/u, /\/lodash@4\.17\.21\/_baseGet\.js$/u],
};
const lodashGetProbe = `globalThis.smokeResult = [get({ a: [{ b: 42 }] }, "a[0].b"), get({}, "a.b", "fallback")];`;
const lodashGetEsmSource = `import get from "lodash/get";
${lodashGetProbe}`;
const lodashGetCjsSource = `const get = require("lodash/get");
${lodashGetProbe}`;

const nanoidVersions = { nanoid: "3.3.8" };
const nanoidNonSecureEsmEntry = /\/nanoid@3\.3\.8\/non-secure\/index\.js$/u;
const nanoidNonSecureCjsEntry = /\/nanoid@3\.3\.8\/non-secure\/index\.cjs$/u;
// The metafile may name the requested subpath, not the file UNPKG redirects to.
const nanoidNonSecureUnpkgRequest = /\/nanoid@3\.3\.8\/non-secure(?:\/index\.js)?$/u;
const nanoidNonSecureResult = [12, true, "xxxx"];
const nanoidNonSecureProbe = `const id = nanoid.nanoid(12);
const result = [id.length, /^[A-Za-z0-9_-]+$/.test(id), nanoid.customAlphabet("x", 4)()];`;
const nanoidNonSecureEsmSource = `import * as nanoid from "nanoid/non-secure";
${nanoidNonSecureProbe}
globalThis.smokeResult = result;`;
// esbuild's require() wrapper for the ESM entry has this marker; Nano ID's CJS entry does not.
const nanoidNonSecureCjsSource = `const nanoid = require("nanoid/non-secure");
${nanoidNonSecureProbe}
globalThis.smokeResult = { result, usesEsmEntry: nanoid.__esModule === true };`;
const nanoidPrivateProbe = `globalThis.smokeResult = nanoid.customAlphabet("x", 4)();`;
const nanoidPrivateEsmSource = `import * as nanoid from "nanoid/non-secure/index.js";
${nanoidPrivateProbe}`;
const nanoidPrivateCjsSource = `const nanoid = require("nanoid/non-secure/index.js");
${nanoidPrivateProbe}`;
const nanoidPrivateDenial =
  /Cannot resolve nanoid\/non-secure\/index\.js: Error: Missing "\.\/non-secure\/index\.js" specifier in "nanoid" package/u;

/** Covers packed Node consumers with pinned CDN graphs, entry checks, and resolution controls. */
export const nodeCases = [
  // Single CommonJS package, consumed with either import or require.
  {
    id: "jsdelivr-raw-is-number-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: isNumberEsmSource,
    ...isNumberFixture,
  },
  {
    id: "jsdelivr-raw-is-number-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: isNumberCjsSource,
    ...isNumberFixture,
  },
  {
    id: "unpkg-raw-is-number-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: isNumberEsmSource,
    ...isNumberFixture,
  },
  {
    id: "unpkg-raw-is-number-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: isNumberCjsSource,
    ...isNumberFixture,
  },

  // CommonJS dependency graph with an extensionless main and Node built-ins.
  {
    id: "jsdelivr-raw-debug-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: debugEsmSource,
    ...debugFixture,
    esbuildLimitation: /Dynamic require of "tty" is not supported/u,
  },
  {
    id: "jsdelivr-raw-debug-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: debugCjsSource,
    ...debugFixture,
  },
  {
    id: "unpkg-raw-debug-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: debugEsmSource,
    ...debugFixture,
    esbuildLimitation: /Dynamic require of "tty" is not supported/u,
  },
  {
    id: "unpkg-raw-debug-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: debugCjsSource,
    ...debugFixture,
  },
  {
    id: "unpkg-raw-debug-esm-create-require",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: debugEsmSource,
    ...debugFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },
  {
    id: "jsdelivr-raw-debug-esm-create-require",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: debugEsmSource,
    ...debugFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },
  {
    id: "unpkg-raw-debug-pin-before-probe",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: debugCjsSource,
    ...debugFixture,
    forbiddenRequests: [/^https:\/\/unpkg\.com\/supports-color(?:\/|\?|$)/u],
  },
  {
    id: "jsdelivr-raw-ms-explicit-index-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: `import ms from "https://cdn.jsdelivr.net/npm/ms@2.1.2/index.js";
globalThis.smokeResult = [ms("2h"), ms(7200000)];`,
    versions: { ms: "2.1.2" },
    expected: [7200000, "2h"],
    inputs: [/\/ms@2\.1\.2\/index\.js$/u],
  },

  // Legacy directory main with dependencies of its own.
  {
    id: "jsdelivr-raw-chalk-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: chalkEsmSource,
    ...chalkFixture,
    esbuildLimitation: /Dynamic require of "os" is not supported/u,
  },
  {
    id: "jsdelivr-raw-chalk-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: chalkCjsSource,
    ...chalkFixture,
  },
  {
    id: "unpkg-raw-chalk-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: chalkEsmSource,
    ...chalkFixture,
    esbuildLimitation: /Dynamic require of "os" is not supported/u,
  },
  {
    id: "unpkg-raw-chalk-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: chalkCjsSource,
    ...chalkFixture,
  },
  {
    id: "unpkg-raw-chalk-esm-create-require",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: chalkEsmSource,
    ...chalkFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },
  {
    id: "jsdelivr-raw-chalk-esm-create-require",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: chalkEsmSource,
    ...chalkFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },

  // Default index with a transitive JSON input.
  {
    id: "jsdelivr-raw-mime-types-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: mimeTypesEsmSource,
    ...mimeTypesFixture,
    esbuildLimitation: /Dynamic require of "path" is not supported/u,
  },
  {
    id: "jsdelivr-raw-mime-types-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: mimeTypesCjsSource,
    ...mimeTypesFixture,
  },
  {
    id: "unpkg-raw-mime-types-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: mimeTypesEsmSource,
    ...mimeTypesFixture,
    esbuildLimitation: /Dynamic require of "path" is not supported/u,
  },
  {
    id: "unpkg-raw-mime-types-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: mimeTypesCjsSource,
    ...mimeTypesFixture,
  },
  {
    id: "unpkg-raw-mime-types-esm-create-require",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: mimeTypesEsmSource,
    ...mimeTypesFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },
  {
    id: "jsdelivr-raw-mime-types-esm-create-require",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: mimeTypesEsmSource,
    ...mimeTypesFixture,
    buildOptions: nodeEsmCreateRequireBanner,
  },

  // Extensionless deep import without an exports map.
  {
    id: "jsdelivr-raw-lodash-get-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: lodashGetEsmSource,
    ...lodashGetFixture,
  },
  {
    id: "jsdelivr-raw-lodash-get-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: lodashGetCjsSource,
    ...lodashGetFixture,
  },
  {
    id: "unpkg-raw-lodash-get-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: lodashGetEsmSource,
    ...lodashGetFixture,
  },
  {
    id: "unpkg-raw-lodash-get-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: lodashGetCjsSource,
    ...lodashGetFixture,
  },
  {
    id: "jsdelivr-raw-lodash-get-explicit-js-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: `import get from "lodash/get.js";
${lodashGetProbe}`,
    ...lodashGetFixture,
    inputs: [/\/lodash@4\.17\.21\/get\.js$/u, /\/lodash@4\.17\.21\/_baseGet\.js$/u],
  },

  // The raw manifest resolver selects different files for import and require.
  {
    id: "jsdelivr-raw-nanoid-non-secure-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: nanoidNonSecureEsmSource,
    versions: nanoidVersions,
    expected: nanoidNonSecureResult,
    inputs: [nanoidNonSecureEsmEntry],
  },
  {
    id: "jsdelivr-raw-nanoid-non-secure-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: nanoidNonSecureCjsSource,
    versions: nanoidVersions,
    expected: { result: nanoidNonSecureResult, usesEsmEntry: false },
    inputs: [nanoidNonSecureCjsEntry],
  },
  {
    id: "unpkg-raw-nanoid-non-secure-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: nanoidNonSecureEsmSource,
    versions: nanoidVersions,
    expected: nanoidNonSecureResult,
    inputs: [nanoidNonSecureEsmEntry],
  },
  {
    id: "unpkg-raw-nanoid-non-secure-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: nanoidNonSecureCjsSource,
    versions: nanoidVersions,
    expected: { result: nanoidNonSecureResult, usesEsmEntry: false },
    inputs: [nanoidNonSecureCjsEntry],
  },

  // A published file is not necessarily a public package subpath.
  {
    id: "jsdelivr-raw-nanoid-private-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: nanoidPrivateEsmSource,
    versions: nanoidVersions,
    deny: nanoidPrivateDenial,
  },
  {
    id: "jsdelivr-raw-nanoid-private-cjs",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "cjs",
    source: nanoidPrivateCjsSource,
    versions: nanoidVersions,
    deny: nanoidPrivateDenial,
  },
  {
    id: "unpkg-raw-nanoid-private-esm",
    provider: "unpkg-raw",
    platform: "node",
    format: "esm",
    source: nanoidPrivateEsmSource,
    versions: nanoidVersions,
    deny: nanoidPrivateDenial,
  },
  {
    id: "unpkg-raw-nanoid-private-cjs",
    provider: "unpkg-raw",
    platform: "node",
    format: "cjs",
    source: nanoidPrivateCjsSource,
    versions: nanoidVersions,
    deny: nanoidPrivateDenial,
  },
  {
    id: "jsdelivr-raw-nanoid-private-explicit-url-esm",
    provider: "jsdelivr-raw",
    platform: "node",
    format: "esm",
    source: `import * as nanoid from "https://cdn.jsdelivr.net/npm/nanoid@3.3.8/non-secure/index.js";
${nanoidPrivateProbe}`,
    versions: nanoidVersions,
    expected: "xxxx",
    inputs: [nanoidNonSecureEsmEntry],
  },

  // Provider-selected UNPKG serves the ESM entry even for require and allows the private file.
  {
    id: "unpkg-provider-nanoid-non-secure-esm",
    provider: "unpkg-provider",
    platform: "node",
    format: "esm",
    source: nanoidNonSecureEsmSource,
    versions: nanoidVersions,
    expected: nanoidNonSecureResult,
    inputs: [nanoidNonSecureUnpkgRequest],
  },
  {
    id: "unpkg-provider-nanoid-non-secure-cjs",
    provider: "unpkg-provider",
    platform: "node",
    format: "cjs",
    source: nanoidNonSecureCjsSource,
    versions: nanoidVersions,
    expected: { result: nanoidNonSecureResult, usesEsmEntry: true },
    inputs: [nanoidNonSecureUnpkgRequest],
  },
  {
    id: "unpkg-provider-nanoid-private-esm",
    provider: "unpkg-provider",
    platform: "node",
    format: "esm",
    source: nanoidPrivateEsmSource,
    versions: nanoidVersions,
    expected: "xxxx",
    inputs: [nanoidNonSecureEsmEntry],
  },
  {
    id: "unpkg-provider-nanoid-private-cjs",
    provider: "unpkg-provider",
    platform: "node",
    format: "cjs",
    source: nanoidPrivateCjsSource,
    versions: nanoidVersions,
    expected: "xxxx",
    inputs: [nanoidNonSecureEsmEntry],
  },
];
