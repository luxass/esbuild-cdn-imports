import type { Arbitrary } from "fast-check";
import fc from "fast-check";
import { HttpResponse } from "msw";

import type { Options } from "../../src/index";
import { cdnBody, cdnManifest } from "../offline/cdn-http";

/** A provider's actual package host and expected handling of source imports. */
export interface GraphProvider {
  label: string;
  base: string;
  options: Options;
  buildStyle: "raw" | "esm-sh" | "jsdelivr-esm" | "unpkg-esm";
}

const graphNode = fc.record({
  value: fc.integer({ min: -50, max: 50 }),
  extraEdge: fc.option(fc.nat({ max: 20 }), { nil: undefined }),
  commonJs: fc.boolean(),
  rootRelative: fc.boolean(),
  query: fc.boolean(),
});

/** Builds shrinkable graphs with reachable modules, optional cycles, and both module formats. */
export const packageGraph = fc.record({
  id: fc.nat({ max: 10_000 }),
  scoped: fc.boolean(),
  version: fc.constantFrom("1.2.3", "2.0.0-beta.3", "3.4.5+build.2", "next", "latest"),
  wildcard: fc.boolean(),
  requireEntry: fc.boolean(),
  redirect: fc.boolean(),
  platform: fc.constantFrom("node" as const, "browser" as const),
  nodes: fc.array(graphNode, { minLength: 2, maxLength: 6 }),
});

type Graph = typeof packageGraph extends Arbitrary<infer Value> ? Value : never;
type Route = ReturnType<typeof cdnBody>;

function importPath(url: URL, rootRelative: boolean): string {
  return rootRelative
    ? url.pathname + url.search
    : `./${url.pathname.split("/").at(-1)}${url.search}`;
}

function generatedModule(index: number, graph: Graph, urls: URL[]): string {
  const node = graph.nodes[index];
  if (!node) throw new Error(`Missing generated module ${index}`);
  const edges = new Set<number>();
  // The chain makes every module reachable. The extra edge may form a cycle.
  if (index + 1 < graph.nodes.length) edges.add(index + 1);
  if (node.extraEdge !== undefined) edges.add(node.extraEdge % graph.nodes.length);
  const imports: string[] = [];
  const calls: string[] = [];
  for (const edge of edges) {
    const child = urls[edge];
    if (!child) throw new Error(`Missing generated module URL ${edge}`);
    const path = JSON.stringify(importPath(child, node.rootRelative));
    if (node.commonJs) calls.push(`require(${path}).walk(seen)`);
    else {
      imports.push(`import { walk as next${edge} } from ${path};`);
      calls.push(`next${edge}(seen)`);
    }
  }
  const walk = `function walk(seen) {
    if (seen.has(${index})) return 0;
    seen.add(${index});
    return ${[String(node.value), ...calls].join(" + ")};
  }`;
  return [...imports, walk, node.commonJs ? "exports.walk = walk;" : "export { walk };"].join("\n");
}

/** Returns exact HTTP routes and an independent arithmetic oracle for the generated bundle. */
export function materializeGraph(provider: GraphProvider, graph: Graph) {
  const name = `${graph.scoped ? "@fixture/" : ""}pkg-${graph.id}`;
  const root = `${provider.base}/${name}@${graph.version}`;
  const subpath = graph.wildcard ? `/run/item-${graph.id}` : "";
  const specifier = name + (graph.version === "latest" ? "" : `@${graph.version}`) + subpath;
  const entryName = graph.wildcard ? `entry-item-${graph.id}` : "entry";
  const mode = graph.requireEntry ? "cjs" : "mjs";
  const style = provider.buildStyle;
  // A provider that builds the import chooses the entry, so the plugin requests its package URL.
  const providerBuilt =
    style === "unpkg-esm" ||
    style === "esm-sh" ||
    (style === "jsdelivr-esm" && !graph.requireEntry);
  // jsDelivr and esm.unpkg.com builds need the manifest only to turn a tag into an exact version.
  const readsManifest = providerBuilt
    ? (style === "jsdelivr-esm" || style === "unpkg-esm") && !/^\d+\.\d+\.\d+/u.test(graph.version)
    : true;
  // esm.unpkg.com builds packages; their manifests come from unpkg.com.
  const manifestBase = style === "unpkg-esm" ? "https://unpkg.com" : provider.base;
  const providerSuffix =
    { "unpkg-esm": "?target=es2022", "jsdelivr-esm": "/+esm" }[style as string] ?? "";
  // The manifest of a tag reports this version, and the provider URL then uses it.
  const pinnedVersion = providerBuilt && readsManifest ? "9.8.7" : undefined;
  const builtRoot = pinnedVersion ? `${provider.base}/${name}@${pinnedVersion}` : root;
  const entryUrl = providerBuilt
    ? `${builtRoot}${subpath}${providerSuffix}`
    : `${root}/dist/${entryName}.${mode}`;
  const finalUrl = graph.redirect
    ? `${builtRoot}/resolved/${entryName}.${mode}?redirect=1`
    : entryUrl;

  const urls = graph.nodes.map((node, index) => {
    const file = `chunk-${index}.${node.commonJs ? "cjs" : "mjs"}`;
    const url = new URL(`./${file}`, finalUrl);
    if (node.query) url.searchParams.append("flavor", `${graph.id}//${index}`);
    return url;
  });
  const firstUrl = urls[0];
  if (!firstUrl) throw new Error("Generated graph must have at least one module");
  const firstPath = JSON.stringify(importPath(firstUrl, graph.nodes[0]?.rootRelative ?? false));
  const entryCommonJs = graph.requireEntry && !providerBuilt;
  const source = entryCommonJs
    ? `exports.walk = require(${firstPath}).walk;`
    : `export { walk } from ${firstPath};`;
  const routes: Route[] = [];
  if (readsManifest) {
    routes.push(
      cdnManifest(`${manifestBase}/${name}@${graph.version}/package.json`, {
        name,
        ...(pinnedVersion ? { version: pinnedVersion } : {}),
        exports: {
          [graph.wildcard ? "./run/*" : "."]: {
            import: `./dist/${graph.wildcard ? "entry-*" : "entry"}.mjs`,
            require: `./dist/${graph.wildcard ? "entry-*" : "entry"}.cjs`,
          },
        },
      }),
    );
  }
  if (graph.redirect) {
    routes.push({ url: entryUrl, response: () => HttpResponse.redirect(finalUrl, 302) });
  }
  routes.push(cdnBody(finalUrl, source));
  for (const [index, url] of urls.entries())
    routes.push(cdnBody(url.href, generatedModule(index, graph, urls)));
  const input = graph.requireEntry
    ? `export const actual = require(${JSON.stringify(specifier)}).walk(new Set());`
    : `import { walk } from ${JSON.stringify(specifier)}; export const actual = walk(new Set());`;
  return { routes, input, total: graph.nodes.reduce((sum, node) => sum + node.value, 0) };
}
