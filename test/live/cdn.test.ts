import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { CDNImports } from "../../src/index";
import type { Options } from "../../src/index";

const CDN_HOSTS = new Set(["esm.sh", "cdn.jsdelivr.net", "unpkg.com", "esm.unpkg.com"]);

function verifyProxy() {
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (
    !proxy ||
    process.env.NODE_USE_ENV_PROXY !== "1" ||
    Number(process.versions.node.split(".")[0]) < 24
  ) {
    throw new Error("Live tests require Node.js 24+, HTTPS_PROXY and NODE_USE_ENV_PROXY=1");
  }
  const proxyUrl = new URL(proxy);
  if (!["http:", "https:"].includes(proxyUrl.protocol))
    throw new Error("HTTPS_PROXY must be an HTTP(S) proxy");
  const bypass = `${process.env.no_proxy ?? ""},${process.env.NO_PROXY ?? ""}`
    .toLowerCase()
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/^\*?\./u, "")
        .replace(/:\d+$/u, ""),
    );
  if (
    [...CDN_HOSTS].some((host) =>
      bypass.some((item) => item === "*" || host === item || host.endsWith(`.${item}`)),
    )
  ) {
    throw new Error("Live tests refuse NO_PROXY entries that bypass a CDN host");
  }
}

const fetchLive: typeof fetch = async (input, init) => {
  verifyProxy();
  let url = new URL(input instanceof Request ? input.url : String(input));
  for (let redirects = 0; redirects < 6; redirects++) {
    if (url.protocol !== "https:" || !CDN_HOSTS.has(url.hostname)) {
      throw new Error(`Unexpected live CDN origin: ${url.origin}`);
    }
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error(`Missing redirect location from ${url.origin}`);
    url = new URL(location, url);
  }
  throw new Error("Too many redirects for a live CDN request");
};

const PROVIDERS: { label: string; options: Options }[] = [
  { label: "esm.sh", options: { cdn: "esm" } },
  { label: "jsDelivr", options: { cdn: "jsdelivr" } },
  { label: "UNPKG", options: { cdn: "unpkg" } },
  { label: "esm.unpkg.com", options: { cdn: "unpkg", useUnpkgEsm: true } },
];

const LIVE_FIXTURES = [
  {
    name: "CommonJS package",
    source:
      'import isNumber from "is-number@7.0.0"; export const result = [isNumber(42), isNumber("x")];',
  },
  {
    name: "package exports subpath",
    source:
      'import { dequal } from "dequal@2.0.3/lite"; export const result = [dequal([1], [1]), dequal([1], [2])];',
  },
  {
    name: "scoped package and transitive dependencies",
    source:
      'import { computed, ref } from "@vue/reactivity@3.5.13"; const value = ref(3); const doubled = computed(() => value.value * 2); export const result = [doubled.value === 6, doubled.value === 4];',
  },
];

describe.each(PROVIDERS)("$label", ({ options }) => {
  const cases = LIVE_FIXTURES.flatMap((fixture) =>
    ["browser", "node"].map((platform) => ({
      ...fixture,
      platform: platform as "browser" | "node",
    })),
  );
  it.each(cases)("bundles and runs a pinned $name for $platform", async ({ platform, source }) => {
    const result = await build({
      stdin: { contents: source },
      bundle: true,
      platform,
      write: false,
      format: "iife",
      globalName: "smoke",
      plugins: [CDNImports({ ...options, fetch: fetchLive })],
    });
    const globals: { smoke?: { result: boolean[] }; process?: { env: { NODE_ENV: string } } } = {};
    if (platform === "node") globals.process = { env: { NODE_ENV: "production" } };
    runInNewContext(result.outputFiles[0]?.text ?? "", globals);
    expect(globals.smoke?.result).toEqual([true, false]);
  });
});
