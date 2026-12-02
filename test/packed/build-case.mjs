import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { join } from "node:path";

import { build, version } from "esbuild";
import { CDNImports } from "esbuild-plugin-cdn-imports";

import { cases, providers } from "./cases.mjs";

const fixture = cases.find(({ id }) => id === process.argv[2]);
assert(
  fixture && Object.hasOwn(providers, fixture.provider),
  "Unknown packed consumer case or provider",
);
assert.equal(version, "0.25.5");
const require = createRequire(import.meta.url);
const commonjs = require("esbuild-plugin-cdn-imports");
const requests = [];
const redirects = new Map();
const proxyOrigin = new URL(process.env.HTTPS_PROXY).origin;
const connectedHosts = new Set();
subscribe("undici:client:sendHeaders", ({ request }) => {
  if (request.method === "CONNECT" && request.origin === proxyOrigin)
    connectedHosts.add(request.path);
});
subscribe("undici:request:headers", ({ request, response }) => {
  if (!request.origin?.startsWith("https:") || request.method === "CONNECT") return;
  const url = request.origin + request.path;
  const headers = response.headers.map(String);
  const location = headers.findIndex(
    (value, index) => index % 2 === 0 && value.toLowerCase() === "location",
  );
  const redirect = location === -1 ? undefined : new URL(headers[location + 1], url).href;
  if (response.statusCode >= 300 && response.statusCode < 400 && redirect)
    redirects.set(url, redirect);
  requests.push({ method: request.method, url, status: response.statusCode, redirect });
});

const result = await runCase();
console.log(
  JSON.stringify({
    id: fixture.id,
    provider: fixture.provider,
    ...result,
    requests,
    proxyConnects: [...connectedHosts],
  }),
);

async function runCase() {
  const format = fixture.buildOptions?.format ?? fixture.format ?? "iife";
  const platform = fixture.buildOptions?.platform ?? fixture.platform ?? "browser";
  // Use the CJS entry of the installed plugin for CJS consumer builds.
  const plugin = format === "cjs" ? commonjs.CDNImports : CDNImports;
  let bundle;
  try {
    bundle = await build({
      stdin: { contents: fixture.source, sourcefile: "fixture.js", resolveDir: process.cwd() },
      format,
      platform,
      target: "es2022",
      ...fixture.buildOptions,
      define: { "process.env.NODE_ENV": '"production"', ...fixture.buildOptions?.define },
      outfile: "entry.js",
      bundle: true,
      logLevel: "silent",
      metafile: true,
      write: false,
      plugins: [
        plugin({
          ...providers[fixture.provider],
          versions: fixture.versions,
          ...fixture.pluginOptions,
        }),
      ],
    });
  } catch (error) {
    const errors = error.errors?.map(({ text, location }) => ({ text, file: location?.file })) ?? [
      { text: String(error.message) },
    ];
    if (fixture.deny && connectedHosts.size && errors.some(({ text }) => fixture.deny.test(text))) {
      return { status: "expected-denial", errors };
    }
    return { status: "build-failure", errors };
  }
  const moduleUrls = new Set();
  const externalImports = new Set();
  for (const output of Object.values(bundle.metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (!input.startsWith("cdn-imports:") || bytesInOutput === 0) continue;
      moduleUrls.add(input.slice("cdn-imports:".length));
    }
    for (const { path, external } of output.imports) {
      if (external) externalImports.add(path);
    }
  }
  const inputs = [...new Set([...moduleUrls].map(finalUrl))];
  const graphErrors = [];
  if (!connectedHosts.size)
    graphErrors.push("No CONNECT to the configured HTTPS proxy was observed");
  if (fixture.deny)
    graphErrors.push(`Build accepted a path that should have been rejected: ${fixture.deny}`);
  if (!inputs.length) graphErrors.push("No CDN module contributed to the output");
  for (const pattern of fixture.inputs ?? []) {
    if (!inputs.some((url) => pattern.test(url))) graphErrors.push(`Missing CDN input: ${pattern}`);
  }
  for (const pattern of fixture.excludedInputs ?? []) {
    if (inputs.some((url) => pattern.test(url)))
      graphErrors.push(`Unexpected CDN input: ${pattern}`);
  }
  for (const pattern of fixture.uniqueInputs ?? []) {
    const matching = [...moduleUrls].filter((url) => pattern.test(url));
    if (matching.length !== 1) {
      graphErrors.push(`Expected one CDN input matching ${pattern}; got ${matching.join(", ")}`);
    }
  }
  for (const pattern of fixture.requiredRequests ?? []) {
    if (!requests.some(({ url }) => pattern.test(url))) {
      graphErrors.push(`Missing CDN request: ${pattern}`);
    }
  }
  for (const pattern of fixture.forbiddenRequests ?? []) {
    if (requests.some(({ url }) => pattern.test(url)))
      graphErrors.push(`Unexpected CDN request: ${pattern}`);
  }
  if (fixture.externalImports) {
    const unexpected = [...externalImports].filter(
      (path) => !fixture.externalImports.includes(path),
    );
    const absent = fixture.externalImports.filter((path) => !externalImports.has(path));
    if (unexpected.length || absent.length)
      graphErrors.push(
        `Expected externals ${fixture.externalImports.join(", ")}; got ${[...externalImports].join(", ")}`,
      );
  } else {
    const unexpected = [...externalImports].filter(
      (path) => platform !== "node" || !isBuiltin(path),
    );
    if (unexpected.length)
      graphErrors.push(`Unexpected external imports: ${unexpected.join(", ")}`);
  }
  for (const asset of fixture.assets ?? []) {
    const file = bundle.outputFiles.find(({ path }) => asset.path.test(path));
    if (!file) graphErrors.push(`Missing output: ${asset.path}`);
    else if (
      asset.header &&
      !Buffer.from(file.contents)
        .subarray(0, asset.header.length / 2)
        .toString("hex")
        .startsWith(asset.header)
    ) {
      graphErrors.push(`Wrong binary header in ${asset.path}`);
    } else if (asset.text && !asset.text.test(file.text)) {
      graphErrors.push(`Missing text ${asset.text} in ${asset.path}`);
    }
  }

  const graph = {
    inputs,
    moduleUrls: [...moduleUrls],
    externalImports: [...externalImports],
    outputs: bundle.outputFiles.map(({ path, contents }) => ({ path, bytes: contents.length })),
    warnings: bundle.warnings.map(({ text }) => text),
    graphErrors,
  };
  if (!Object.hasOwn(fixture, "expected"))
    return { ...graph, status: graphErrors.length ? "graph-failure" : "build-pass" };
  // Do not execute a bundle with unexpected externals or an unverified network route.
  if (
    !connectedHosts.size ||
    [...externalImports].some((path) => platform !== "node" || !isBuiltin(path))
  ) {
    return { ...graph, status: "graph-failure" };
  }
  const runtime = await runBundle(bundle.outputFiles, platform, format);
  return {
    ...graph,
    ...runtime,
    status: runtime.error ? "runtime-failure" : graphErrors.length ? "graph-failure" : "pass",
  };
}

function finalUrl(url) {
  const seen = new Set();
  while (redirects.has(url) && !seen.has(url)) {
    seen.add(url);
    url = redirects.get(url);
  }
  return url;
}

async function runBundle(files, platform, format) {
  const file = files.find(({ path }) => path.endsWith("/entry.js"));
  assert(file, "Expected one JavaScript entry file");
  const extension = { cjs: "cjs", esm: "mjs", iife: "js" }[format];
  const filename = join(process.cwd(), `runtime-bundle.${extension}`);
  const script = join(process.cwd(), "runtime.mjs");
  await writeFile(filename, file.contents);
  const child = spawnSync(
    "unshare",
    [
      "-Urn",
      "--",
      process.execPath,
      "--permission",
      `--allow-fs-read=${filename}`,
      `--allow-fs-read=${script}`,
      script,
      filename,
      platform,
      format,
    ],
    { env: {}, encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 },
  );
  if (child.status !== 0)
    return { error: child.error?.message ?? (child.stderr.trim() || `Exit ${child.status}`) };
  try {
    const output = JSON.parse(child.stdout);
    assert.deepEqual(output, fixture.expected);
    return { output };
  } catch (error) {
    return { output: child.stdout.trim(), expected: fixture.expected, error: error.message };
  }
}
