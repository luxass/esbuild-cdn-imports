import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { join } from "node:path";

import { build, version } from "esbuild";
import { CDNImports } from "esbuild-plugin-cdn-imports";

import { cases, providers } from "./cases.mjs";
import { sandboxArgs } from "./runtime-sandbox.mjs";

const fixture = cases.find(({ id }) => id === process.argv[2]);
assert(
  fixture && Object.hasOwn(providers, fixture.provider),
  "Unknown packed consumer case or provider",
);
assert.equal(version, "0.25.5");
const require = createRequire(import.meta.url);
const commonjs = require("esbuild-plugin-cdn-imports");
const requests = [];
const requestsByHandle = new WeakMap();
const getRedirects = new Map();
const proxyOrigin = new URL(process.env.HTTPS_PROXY).origin;
const connectedHosts = new Set();
subscribe("undici:client:sendHeaders", ({ request }) => {
  if (request.method === "CONNECT" && request.origin === proxyOrigin)
    connectedHosts.add(request.path);
});
subscribe("undici:request:create", ({ request }) => {
  if (!request.origin || request.method === "CONNECT") return;
  const record = { method: request.method, url: new URL(request.path, request.origin).href };
  requestsByHandle.set(request, record);
  requests.push(record);
});
subscribe("undici:request:headers", ({ request, response }) => {
  const record = requestsByHandle.get(request);
  if (!record) return;
  record.status = response.statusCode;
  if (response.statusCode < 300 || response.statusCode >= 400) return;
  const headers = response.headers.map(String);
  const location = headers.findIndex(
    (value, index) => index % 2 === 0 && value.toLowerCase() === "location",
  );
  if (location === -1) return;
  record.redirect = new URL(headers[location + 1], record.url).href;
  if (request.method === "GET") getRedirects.set(record.url, record.redirect);
});

const knownLimitation =
  fixture.esbuildLimitation ?? fixture.providerLimitation ?? fixture.pluginLimitation;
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
  const resolveDir = fixture.projectDependencies
    ? await writeCaseProject(fixture.id, fixture.projectDependencies)
    : process.cwd();
  let bundle;
  try {
    bundle = await build({
      stdin: { contents: fixture.source, sourcefile: "fixture.js", resolveDir },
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
    const warnings = (error.warnings ?? []).map(({ text }) => text);
    if (knownLimitation && errors.some(({ text }) => knownLimitation.test(text))) {
      return { status: "known-limitation", errors, warnings };
    }
    if (
      fixture.deny &&
      proxyErrors().length === 0 &&
      errors.some(({ text }) => fixture.deny.test(text)) &&
      (fixture.requiredWarnings ?? []).every((pattern) =>
        warnings.some((text) => pattern.test(text)),
      )
    ) {
      return { status: "expected-denial", errors, warnings };
    }
    return { status: "build-failure", errors, warnings };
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
  const routeErrors = proxyErrors();
  const graphErrors = [...routeErrors];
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
  for (const pattern of fixture.requiredWarnings ?? []) {
    if (!bundle.warnings.some(({ text }) => pattern.test(text))) {
      graphErrors.push(`Missing build warning: ${pattern}`);
    }
  }
  for (const pattern of fixture.forbiddenWarnings ?? []) {
    const unexpectedWarning = bundle.warnings.find(({ text }) => pattern.test(text));
    if (unexpectedWarning) {
      graphErrors.push(`Unexpected build warning matching ${pattern}: ${unexpectedWarning.text}`);
    }
  }
  for (const pattern of fixture.forbiddenRequests ?? []) {
    if (requests.some(({ url }) => pattern.test(url)))
      graphErrors.push(`Unexpected CDN request: ${pattern}`);
  }
  const unexpected = [...externalImports].filter((path) =>
    fixture.externalImports
      ? !fixture.externalImports.includes(path)
      : platform !== "node" || !isBuiltin(path),
  );
  const absent = fixture.externalImports?.filter((path) => !externalImports.has(path)) ?? [];
  if (unexpected.length) graphErrors.push(`Unexpected external imports: ${unexpected.join(", ")}`);
  if (absent.length) graphErrors.push(`Missing external imports: ${absent.join(", ")}`);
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
    routeErrors.length ||
    unexpected.length ||
    absent.length ||
    [...externalImports].some((path) => platform !== "node" || !isBuiltin(path))
  ) {
    return { ...graph, status: "graph-failure" };
  }
  const runtime = await runBundle(bundle.outputFiles, platform, format);
  if (knownLimitation) {
    // The failure belongs to esbuild or to the provider's own build, and a control case or an
    // explicit URL import shows the same result without this plugin's resolution. Or it is a
    // documented limit of the plugin's own rules, which a case beside it shows how to avoid.
    const observed = runtime.error !== undefined && knownLimitation.test(runtime.error);
    return {
      ...graph,
      ...runtime,
      status: observed && !graphErrors.length ? "known-limitation" : "runtime-failure",
      ...(observed ? {} : { error: `Expected limitation ${knownLimitation} did not occur` }),
    };
  }
  return {
    ...graph,
    ...runtime,
    status: runtime.error ? "runtime-failure" : graphErrors.length ? "graph-failure" : "pass",
  };
}

// A case with `projectDependencies` builds from a directory of its own. The `package.json`
// there is the nearest one to the entry, so it is the project that the plugin reads, and the
// consumer's own `package.json` above it is not read.
async function writeCaseProject(id, dependencies) {
  const directory = join(process.cwd(), "case-projects", id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ name: "packed-case-project", private: true, dependencies }, null, 2),
  );
  return directory;
}

function proxyErrors() {
  if (!requests.length) return ["No CDN requests were observed"];
  const errors = new Set();
  for (const { url } of requests) {
    const { protocol, hostname, port } = new URL(url);
    if (protocol !== "https:" || !connectedHosts.has(`${hostname}:${port || "443"}`)) {
      errors.add(`No verified HTTPS proxy route for ${new URL(url).origin}`);
    }
  }
  return [...errors];
}

function finalUrl(url) {
  const seen = new Set();
  while (getRedirects.has(url) && !seen.has(url)) {
    seen.add(url);
    url = getRedirects.get(url);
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
  const bundlePath = `/bundle.${extension}`;
  const child = spawnSync(
    "bwrap",
    [
      ...sandboxArgs,
      "--ro-bind",
      filename,
      bundlePath,
      "--ro-bind",
      script,
      "/runtime.mjs",
      "--",
      "/node",
      "--permission",
      `--allow-fs-read=${bundlePath}`,
      "--allow-fs-read=/runtime.mjs",
      "/runtime.mjs",
      bundlePath,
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
