import type { Arbitrary } from "fast-check";
import fc from "fast-check";
import { expect, it } from "vitest";

import type { CdnBuildOptions, Options } from "../../src/index";
import { buildCdnCase, readCdnCaseValue } from "../offline/build-cdn-case";
import { cdnBody, cdnManifest, useCdnHttp } from "../offline/cdn-http";
import { readCdnFuzzSettings } from "./fuzz-settings";

const settings = fc.record({
  id: fc.nat({ max: 10_000 }),
  scoped: fc.boolean(),
  dependencies: fc.uniqueArray(fc.nat({ max: 30 }), { maxLength: 3 }),
  alias: fc.boolean(),
  external: fc.constantFrom("none", "some", "all"),
  target: fc.constantFrom("node" as const, "es2022" as const),
  development: fc.boolean(),
  extraCondition: fc.boolean(),
  noBundle: fc.boolean(),
});
type QueryCase = typeof settings extends Arbitrary<infer Value> ? Value : never;

type Mode = "esm" | "esm-published" | "unpkg-published" | "unpkg-esm";

function putList(url: URL, key: string, values: readonly string[]) {
  if (values.length > 0) url.searchParams.set(key, values.join(","));
}

function materializeQueryOptions(mode: Mode, input: QueryCase) {
  const name = `${input.scoped ? "@fixture/" : ""}pkg-${input.id}`;
  const specifier = `${name}/feature`;
  const version = "2.5.0";
  const suffix = `${name}@${version}`;
  const deps = input.dependencies.map((id) => `@fixture/dep-${id}@${id + 1}.2.0`);
  const conditions = input.extraCondition ? ["browser", `fixture-${input.id}`] : ["browser"];
  const aliases = input.alias ? { "@fixture/source": "@fixture/target" } : undefined;
  const external: CdnBuildOptions["external"] =
    input.external === "all"
      ? true
      : input.external === "some"
        ? ["react", "@fixture/tools/*"]
        : undefined;

  const esm = mode.startsWith("esm");
  const published = mode.endsWith("published");
  const base = esm ? "https://esm.sh" : published ? "https://unpkg.com" : "https://esm.unpkg.com";
  const star = mode === "esm" && external === true ? "*" : "";
  // A published file is named in full, so that no probe request is needed.
  const url = new URL(`${base}/${star}${suffix}/feature${published ? ".mjs" : ""}`);
  const build: CdnBuildOptions = {
    deps,
    alias: aliases,
    external,
    target: input.target,
    conditions,
    dev: input.development,
    bundle: esm && input.noBundle ? "no-bundle" : undefined,
  };
  let pluginOptions: Options;
  if (published) {
    // The build settings must not reach a published file. esm.sh needs its ?raw mark.
    pluginOptions = { cdn: esm ? "esm" : "unpkg", mode: "published", build };
    if (esm) url.searchParams.set("raw", "true");
  } else {
    putList(url, "deps", deps);
    if (input.alias) url.searchParams.set("alias", "@fixture/source:@fixture/target");
    if (esm && input.noBundle) url.searchParams.set("bundle", "false");
    if (input.development) url.searchParams.set("dev", esm ? "true" : "");
    url.searchParams.set("target", input.target);
    putList(url, "conditions", conditions);
    if (Array.isArray(external)) putList(url, "external", external);
    if (!esm && external === true) url.searchParams.set("external", "*");
    if (!esm) url.searchParams.sort();
    pluginOptions = { cdn: esm ? "esm" : "unpkg", mode: "cdn-build", build };
  }
  const child = new URL("./returned.mjs?provider=wire", url);
  // esm.sh serves a published file only with ?raw, also for a relative import of one.
  if (published && esm) child.searchParams.set("raw", "true");
  const routes = [
    cdnBody(url.href, 'export { actual } from "./returned.mjs?provider=wire";'),
    cdnBody(child.href, `export const actual = ${input.id};`),
  ];
  if (published) routes.push(cdnManifest(`${base}/${suffix}/package.json`, { name, version }));
  return {
    routes,
    specifier: published ? `${specifier}.mjs` : specifier,
    options: { ...pluginOptions, versions: { [name]: version } },
  };
}

const serve = useCdnHttp();

it.each(["esm", "esm-published", "unpkg-published", "unpkg-esm"] as const)(
  "%s sends generated query settings only on the package request",
  { timeout: 180_000 },
  async (mode) => {
    await fc.assert(
      fc.asyncProperty(settings, async (input) => {
        const { routes, specifier, options } = materializeQueryOptions(mode, input);
        try {
          serve(routes);
          const result = await buildCdnCase(
            `export { actual } from ${JSON.stringify(specifier)};`,
            options,
          );
          expect(readCdnCaseValue(result.outputFiles?.[0]?.text ?? "")).toBe(input.id);
        } finally {
          serve.verify();
        }
      }),
      readCdnFuzzSettings(),
    );
  },
);
