// Cases for a CDN build that the CDN cannot make. In `auto` mode the plugin chose the build, so
// it loads the published files of the same package request in its place, under the module ID of
// the build, and the build reports one warning with the CDN's reason. With `mode: "cdn-build"`
// the build is a firm choice, and its failure stays what it was: a load error, or jsDelivr's
// stub with its warning. Each case here has such a control beside it.
//
// The `auto` mode of UNPKG never selects a build of esm.unpkg.com. So a failed build there is
// always a firm choice, and the UNPKG cases are controls only.

// The warning of a replaced build, and the warning of jsDelivr's stub that stays in the bundle.
const fallbackWarning = /^Published files replaced a CDN build that failed\./u;
const stubWarning = /The bundle contains jsDelivr's error stub\./u;

// The entry of this package is `index.json`. esm.sh makes no build for it and answers 404 with
// `could not resolve build entry`. esm.unpkg.com answers 404 with a JSON error.
const jsonEntryVersions = { "spdx-license-ids": "3.0.20" };
const jsonEntrySource = `
  import ids from "spdx-license-ids";
  globalThis.smokeResult = [ids.includes("MIT"), ids.includes("GPL-2.0")];
`;
const jsonEntryResult = [true, false];
const jsonEntryBuild = /^https:\/\/esm\.sh\/spdx-license-ids@3\.0\.20\?target=es2022$/u;

const jsonEntryCases = [
  {
    id: "build-fallback-json-entry-esm",
    provider: "esm",
    source: jsonEntrySource,
    versions: jsonEntryVersions,
    expected: jsonEntryResult,
    // The published file is in the bundle under the module ID of the build.
    inputs: [jsonEntryBuild],
    uniqueInputs: [/spdx-license-ids/u],
    requiredRequests: [jsonEntryBuild, /\/spdx-license-ids@3\.0\.20\/index\.json\?raw=true$/u],
    requiredWarnings: [
      /^Published files replaced a CDN build that failed\. esm\.sh could not build https:\/\/esm\.sh\/spdx-license-ids@3\.0\.20\?target=es2022: could not resolve build entry \(HTTP 404\)\. The bundle contains https:\/\/esm\.sh\/spdx-license-ids@3\.0\.20\/index\.json\?raw=true in its place\. Each build makes the failed request again\. To request the published files from the start, add packages: \{ "spdx-license-ids": \{ mode: "published" \} \} to the plugin options\.$/u,
    ],
  },
  // No pin: the import means `latest`, and the published file has the exact version that the
  // request resolved to.
  {
    id: "build-fallback-json-entry-floating-esm",
    provider: "esm",
    source: jsonEntrySource,
    expected: jsonEntryResult,
    uniqueInputs: [/spdx-license-ids/u],
    excludedInputs: [/spdx-license-ids@(?!\d+\.\d+\.\d+[/?])/u],
    requiredWarnings: [
      /esm\.sh could not build https:\/\/esm\.sh\/spdx-license-ids@(\d+\.\d+\.\d+)\?target=es2022: could not resolve build entry \(HTTP 404\)\. The bundle contains https:\/\/esm\.sh\/spdx-license-ids@\1\/index\.json\?raw=true in its place\./u,
    ],
  },
  // The setting that the warning names: no failed request, and no warning.
  {
    id: "build-fallback-json-entry-esm-setting-from-warning-control",
    provider: "esm",
    pluginOptions: { packages: { "spdx-license-ids": { mode: "published" } } },
    source: jsonEntrySource,
    versions: jsonEntryVersions,
    expected: jsonEntryResult,
    inputs: [/\/spdx-license-ids@3\.0\.20\/index\.json\?raw=true$/u],
    forbiddenRequests: [jsonEntryBuild],
    forbiddenWarnings: [fallbackWarning],
  },
  // `mode: "cdn-build"` keeps the failure.
  {
    id: "build-fallback-json-entry-esm-build-control",
    provider: "esm-build",
    source: jsonEntrySource,
    versions: jsonEntryVersions,
    expected: jsonEntryResult,
    providerLimitation:
      /^failed to load https:\/\/esm\.sh\/spdx-license-ids@3\.0\.20\?target=es2022: 404$/u,
  },
  // A build of esm.unpkg.com is always a firm choice, so its failure stays too.
  {
    id: "build-fallback-json-entry-unpkg-esm-control",
    provider: "unpkg-esm",
    source: jsonEntrySource,
    versions: jsonEntryVersions,
    expected: jsonEntryResult,
    providerLimitation:
      /^failed to load https:\/\/esm\.unpkg\.com\/spdx-license-ids@3\.0\.20: 404$/u,
  },
  // The `auto` mode of UNPKG requests published files from the start.
  {
    id: "build-fallback-json-entry-unpkg-raw-control",
    provider: "unpkg-raw",
    source: jsonEntrySource,
    versions: jsonEntryVersions,
    expected: jsonEntryResult,
    inputs: [/^https:\/\/unpkg\.com\/spdx-license-ids@3\.0\.20\/index\.json$/u],
    forbiddenRequests: [/^https:\/\/esm\.unpkg\.com\//u],
    forbiddenWarnings: [fallbackWarning],
  },
];

// jsDelivr answers this build with status 200 and a stub that throws, because the file requires
// `worker_threads`. The published file requires it too, inside a `try` block. A browser build
// leaves that `require()` external, so these cases assert the build and do not run the bundle.
const stubVersions = { "node-domexception": "1.0.0" };
const stubSource = `
  import DOMException from "node-domexception";
  globalThis.smokeResult = typeof DOMException;
`;
const stubBuild = /\/node-domexception@1\.0\.0\/\+esm$/u;
const stubPublishedFile = /\/node-domexception@1\.0\.0\/index\.js$/u;

const jsdelivrStubCases = [
  {
    id: "build-fallback-stub-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: stubSource,
    versions: stubVersions,
    externalImports: ["worker_threads"],
    inputs: [stubBuild],
    requiredRequests: [stubBuild, stubPublishedFile],
    requiredWarnings: [
      /^Published files replaced a CDN build that failed\. jsDelivr could not build https:\/\/cdn\.jsdelivr\.net\/npm\/node-domexception@1\.0\.0\/\+esm: the file imports an unsupported Node\.js built-in module "worker_threads" \(HTTP 200\)\. The bundle contains https:\/\/cdn\.jsdelivr\.net\/npm\/node-domexception@1\.0\.0\/index\.js in its place\./u,
    ],
    forbiddenWarnings: [stubWarning],
  },
  // `mode: "cdn-build"` keeps the stub and its warning, and requests no published file.
  {
    id: "build-fallback-stub-jsdelivr-esm-control",
    provider: "jsdelivr-esm",
    source: stubSource,
    versions: stubVersions,
    inputs: [stubBuild],
    requiredWarnings: [
      /^jsDelivr could not build https:\/\/cdn\.jsdelivr\.net\/npm\/node-domexception@1\.0\.0\/\+esm as an ES module: the file imports an unsupported Node\.js built-in module "worker_threads"\. The bundle contains jsDelivr's error stub\./u,
    ],
    forbiddenRequests: [stubPublishedFile, /\/node-domexception@1\.0\.0\/package\.json$/u],
    forbiddenWarnings: [fallbackWarning],
  },
];

// jsDelivr answers 404 for the build of a TypeScript file. esbuild can load the published file
// itself, and the file needs nothing of Node, so this bundle runs.
const typeScriptVersions = { "ts-dedent": "2.2.0" };
const typeScriptSource = `
  import { dedent } from "ts-dedent/src/index.ts";
  globalThis.smokeResult = dedent("\\n    first\\n      second\\n  ");
`;
const typeScriptResult = "first\n  second";
const typeScriptBuild = /\/ts-dedent@2\.2\.0\/src\/index\.ts\/\+esm$/u;

const jsdelivrNotFoundCases = [
  {
    id: "build-fallback-404-typescript-file-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: typeScriptSource,
    versions: typeScriptVersions,
    expected: typeScriptResult,
    inputs: [typeScriptBuild],
    requiredWarnings: [
      /^Published files replaced a CDN build that failed\. jsDelivr could not build https:\/\/cdn\.jsdelivr\.net\/npm\/ts-dedent@2\.2\.0\/src\/index\.ts\/\+esm: Couldn't find the requested file \(HTTP 404\)\. The bundle contains https:\/\/cdn\.jsdelivr\.net\/npm\/ts-dedent@2\.2\.0\/src\/index\.ts in its place\./u,
    ],
  },
  {
    id: "build-fallback-404-typescript-file-jsdelivr-esm-control",
    provider: "jsdelivr-esm",
    source: typeScriptSource,
    versions: typeScriptVersions,
    expected: typeScriptResult,
    providerLimitation:
      /^failed to load https:\/\/cdn\.jsdelivr\.net\/npm\/ts-dedent@2\.2\.0\/src\/index\.ts\/\+esm: 404$/u,
  },
];

// jsDelivr answers 500 for this build, after three tries. The published file is a fragment of
// a script that no parser accepts, so esbuild rejects it. The case proves that the plugin read
// the reason of the 500 and loaded the published file: the build has the warning, and the error
// is esbuild's own, about that file.
const serverErrorCases = [
  {
    id: "build-fallback-500-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: 'import "jquery/src/intro.js";',
    versions: { jquery: "2.2.4" },
    deny: /^Unexpected end of file$/u,
    requiredWarnings: [
      /^Published files replaced a CDN build that failed\. jsDelivr could not build https:\/\/cdn\.jsdelivr\.net\/npm\/jquery@2\.2\.4\/src\/intro\.js\/\+esm: Failed to bundle jquery@2\.2\.4 as ESM \(HTTP 500\)\. The bundle contains https:\/\/cdn\.jsdelivr\.net\/npm\/jquery@2\.2\.4\/src\/intro\.js in its place\./u,
    ],
  },
  {
    id: "build-fallback-500-jsdelivr-esm-control",
    provider: "jsdelivr-esm",
    source: 'import "jquery/src/intro.js";',
    versions: { jquery: "2.2.4" },
    deny: /^failed to load https:\/\/cdn\.jsdelivr\.net\/npm\/jquery@2\.2\.4\/src\/intro\.js\/\+esm: 500$/u,
  },
];

// This release of the package exports `./index.mjs`, which it does not contain. jsDelivr has no
// build for it, and the published file does not exist either. The build fails with one error
// that names both failures.
const bothFailCases = [
  {
    id: "build-fallback-both-fail-jsdelivr-auto",
    provider: "jsdelivr-auto",
    source: 'import fetch from "unfetch"; globalThis.smokeResult = typeof fetch;',
    versions: { unfetch: "5.0.0" },
    deny: /^A CDN build failed, and published files could not replace it\. jsDelivr could not build https:\/\/cdn\.jsdelivr\.net\/npm\/unfetch@5\.0\.0\/\+esm: Couldn't find the requested file \(HTTP 404\)\. Published files of unfetch@5\.0\.0: failed to load https:\/\/cdn\.jsdelivr\.net\/npm\/unfetch@5\.0\.0\/index\.mjs: 404$/u,
  },
];

/** Proves that published files replace a failed CDN build in `auto` mode on live CDNs, and that `mode: "cdn-build"` keeps the failure. */
export const buildFallbackCases = [
  ...jsonEntryCases,
  ...jsdelivrStubCases,
  ...jsdelivrNotFoundCases,
  ...serverErrorCases,
  ...bothFailCases,
];
