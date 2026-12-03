const reactVersions = { react: "19.1.0", "react-dom": "19.1.0" };
const reactProduction = { define: { "process.env.NODE_ENV": '"production"' } };
const reactBrowserEntry = /\/react-dom@19\.1\.0\/server\.browser\.js$/u;
const reactNodeEntry = /\/react-dom@19\.1\.0\/server\.node\.js$/u;
const reactEdgeEntry = /\/react-dom@19\.1\.0\/server\.edge\.js$/u;
const reactNodeExternals = ["util", "crypto", "async_hooks", "stream"];
const reactBrowserResult = { html: "<b>probe</b>", readable: "function", pipeable: "undefined" };

function reactServerSource(specifier = "react-dom/server") {
  return `
    import React from "react";
    import * as renderer from ${JSON.stringify(specifier)};
    globalThis.smokeResult = {
      html: renderer.renderToString(React.createElement("b", null, "probe")),
      readable: typeof renderer.renderToReadableStream,
      pipeable: typeof renderer.renderToPipeableStream,
    };
  `;
}

const debugBrowserSource = `
  import debug from "debug";
  globalThis.smokeResult = {
    namespace: debug("probe:dummy").namespace,
    hasBrowserFormatter: typeof debug.formatters.j === "function",
  };
`;

const inspectVersions = { "object-inspect": "1.13.4" };
const inspectEntry = /\/object-inspect@1\.13\.4\/index\.js$/u;
// UNPKG can follow the extensionless request while esbuild keeps it in the metafile.
const inspectNodeHelper = /\/object-inspect@1\.13\.4\/util\.inspect(?:\.js)?$/u;
const inspectSource = `
  import inspect from "object-inspect";
  const value = Object.defineProperty({ ok: true }, Symbol.for("nodejs.util.inspect.custom"), {
    value: () => "node-custom",
  });
  globalThis.smokeResult = inspect(value);
`;

const picocolorsVersions = { picocolors: "1.1.1" };
const picocolorsBrowserEntry = /\/picocolors@1\.1\.1\/picocolors\.browser\.js$/u;
const picocolorsNodeEntry = /\/picocolors@1\.1\.1\/picocolors\.js$/u;

function picocolorsSource(specifier = "picocolors") {
  return `
    import colors from ${JSON.stringify(specifier)};
    globalThis.smokeResult = colors.createColors(true).red("probe");
  `;
}

function rawExportCases(provider, baseUrl) {
  const isJsdelivr = provider === "jsdelivr-raw";
  return [
    {
      id: "react-browser",
      source: reactServerSource(),
      versions: reactVersions,
      buildOptions: reactProduction,
      expected: reactBrowserResult,
      inputs: [reactBrowserEntry],
      excludedInputs: [reactNodeEntry, reactEdgeEntry],
    },
    {
      id: "react-node",
      source: reactServerSource(),
      versions: reactVersions,
      platform: "node",
      // React's Node renderer calls require() for Node builtins.
      format: "cjs",
      buildOptions: reactProduction,
      expected: { html: "<b>probe</b>", readable: "undefined", pipeable: "function" },
      inputs: [reactNodeEntry],
      excludedInputs: [reactBrowserEntry, reactEdgeEntry],
      externalImports: reactNodeExternals,
    },
    {
      id: "react-workerd-condition",
      source: reactServerSource(),
      versions: reactVersions,
      buildOptions: { ...reactProduction, conditions: ["workerd"] },
      inputs: [reactEdgeEntry],
      excludedInputs: [reactBrowserEntry, reactNodeEntry],
    },
    {
      id: "react-explicit-node-subpath",
      source: reactServerSource("react-dom/server.node"),
      versions: reactVersions,
      buildOptions: reactProduction,
      inputs: [reactNodeEntry],
      excludedInputs: [reactBrowserEntry, reactEdgeEntry],
      externalImports: reactNodeExternals,
    },
    {
      id: "debug-browser",
      source: debugBrowserSource,
      versions: { debug: "4.4.0", ms: "2.1.3" },
      expected: { namespace: "probe:dummy", hasBrowserFormatter: true },
      inputs: [/\/debug@4\.4\.0\/src\/browser\.js$/u],
      excludedInputs: [/\/debug@4\.4\.0\/src\/node\.js$/u],
      ...(isJsdelivr ? { issue: "Raw jsDelivr returns 404 for ms@2.1.3/index." } : {}),
    },
    {
      id: "inspect-browser",
      source: inspectSource,
      versions: inspectVersions,
      expected: "{ ok: true }",
      inputs: [inspectEntry],
      excludedInputs: [inspectNodeHelper],
      externalImports: [],
      issue: isJsdelivr
        ? "The false browser remap is ignored; jsDelivr returns 404 for ./util.inspect."
        : "The false browser remap is ignored; UNPKG includes ./util.inspect and leaves util external.",
    },
    {
      id: "inspect-node",
      source: inspectSource,
      versions: inspectVersions,
      platform: "node",
      format: "cjs",
      expected: "node-custom",
      inputs: [inspectEntry, inspectNodeHelper],
      externalImports: ["util"],
      ...(isJsdelivr ? { issue: "Raw jsDelivr returns 404 for ./util.inspect." } : {}),
    },
    {
      id: "colors-browser",
      source: picocolorsSource(),
      versions: picocolorsVersions,
      expected: "probe",
      inputs: [picocolorsBrowserEntry],
      excludedInputs: [picocolorsNodeEntry],
      issue: "The browser object remap is ignored; the Node entry needs process.",
    },
    {
      id: "colors-node",
      source: picocolorsSource(),
      versions: picocolorsVersions,
      platform: "node",
      format: "cjs",
      expected: "\x1b[31mprobe\x1b[39m",
      inputs: [picocolorsNodeEntry],
      excludedInputs: [picocolorsBrowserEntry],
    },
    {
      id: "colors-direct-browser-control",
      source: picocolorsSource(`${baseUrl}picocolors@1.1.1/picocolors.browser.js`),
      versions: picocolorsVersions,
      expected: "probe",
      inputs: [picocolorsBrowserEntry],
      excludedInputs: [picocolorsNodeEntry],
    },
    {
      id: "icon-wildcard",
      source: `
        import { faMugSaucer } from "@fortawesome/free-solid-svg-icons/faMugSaucer";
        globalThis.smokeResult = { name: faMugSaucer.iconName, width: faMugSaucer.icon[0] };
      `,
      versions: { "@fortawesome/free-solid-svg-icons": "6.7.2" },
      expected: { name: "mug-saucer", width: 640 },
      inputs: [/\/@fortawesome\/free-solid-svg-icons@6\.7\.2\/faMugSaucer\.js$/u],
    },
  ].map(({ id, ...testCase }) => ({ id: `${provider}-${id}`, provider, ...testCase }));
}

/** Exercises published package exports and browser mappings with the packed plugin. */
export const exportCases = [
  ...rawExportCases("jsdelivr-raw", "https://cdn.jsdelivr.net/npm/"),
  ...rawExportCases("unpkg-raw", "https://unpkg.com/"),
  {
    id: "unpkg-provider-react-browser",
    provider: "unpkg-provider",
    source: reactServerSource(),
    versions: reactVersions,
    // The CDN condition selects the browser renderer even when esbuild targets Node.
    platform: "node",
    format: "cjs",
    buildOptions: reactProduction,
    pluginOptions: { cdnOptions: { cdn: "unpkg", conditions: ["browser"] } },
    expected: reactBrowserResult,
    requiredRequests: [/\/react-dom@19\.1\.0\/server\?conditions=browser$/u],
    inputs: [
      /\/react-dom@19\.1\.0\/server\.browser\.js(?:\?conditions=browser)?$/u,
      /\/react-dom@19\.1\.0\/cjs\/react-dom-server\.browser\.production\.js$/u,
    ],
    excludedInputs: [reactNodeEntry, reactEdgeEntry],
    externalImports: [],
  },
];
