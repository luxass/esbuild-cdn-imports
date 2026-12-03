import type { Arbitrary } from "fast-check";
import fc from "fast-check";
import { expect, it } from "vitest";

import type { CdnRequestOptions } from "../../src/index";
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

type Mode = "esm" | "esm-raw" | "unpkg-raw" | "unpkg-esm";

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
  const external =
    input.external === "all"
      ? true
      : input.external === "some"
        ? ["react", "@fixture/tools/*"]
        : undefined;

  const esm = mode.startsWith("esm");
  const raw = mode.endsWith("raw");
  const base = esm ? "https://esm.sh" : raw ? "https://unpkg.com" : "https://esm.unpkg.com";
  const star = mode === "esm" && external === true ? "*" : "";
  const url = new URL(`${base}/${star}${suffix}/feature`);
  let cdnOptions: CdnRequestOptions;
  if (mode === "esm-raw") {
    cdnOptions = { cdn: "esm", raw: true };
    url.searchParams.set("raw", "true");
  } else if (mode === "unpkg-raw") {
    cdnOptions = { cdn: "unpkg", conditions };
    putList(url, "conditions", conditions);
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
    cdnOptions = esm
      ? {
          cdn: "esm",
          deps,
          alias: aliases,
          external,
          esbuild: { target: input.target, conditions },
          dev: input.development,
          bundle: input.noBundle ? "no-bundle" : undefined,
        }
      : {
          cdn: "unpkg",
          conditions,
          esm: { target: input.target, deps, alias: aliases, external, dev: input.development },
        };
  }
  const child = new URL("./returned.mjs?provider=wire", url);
  const routes = [
    cdnBody(url.href, 'export { actual } from "./returned.mjs?provider=wire";'),
    cdnBody(child.href, `export const actual = ${input.id};`),
  ];
  if (raw) routes.push(cdnManifest(`${base}/${suffix}/package.json`, { name }));
  return { routes, specifier, options: { cdnOptions, versions: { [name]: version } } };
}

const serve = useCdnHttp();

it.each(["esm", "esm-raw", "unpkg-raw", "unpkg-esm"] as const)(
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
