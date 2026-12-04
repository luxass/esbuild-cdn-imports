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
  /**
   * `esm-sh` and `jsdelivr-auto` are auto mode: a build in a browser build, and published files
   * otherwise. The other build styles ask for the build. An `import` gets the build itself, and
   * the app's `require()` gets a CommonJS view of it.
   */
  buildStyle: "raw" | "esm-sh" | "esm-sh-build" | "jsdelivr-esm" | "jsdelivr-auto" | "unpkg-esm";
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

function withPublishedFileMark(url: string): string {
  const marked = new URL(url);
  marked.searchParams.set("raw", "true");
  return marked.href;
}

/** Returns exact HTTP routes and an independent arithmetic oracle for the generated bundle. */
export function materializeGraph(provider: GraphProvider, graph: Graph) {
  const name = `${graph.scoped ? "@fixture/" : ""}pkg-${graph.id}`;
  const subpath = graph.wildcard ? `/run/item-${graph.id}` : "";
  const specifier = name + (graph.version === "latest" ? "" : `@${graph.version}`) + subpath;
  const entryName = graph.wildcard ? `entry-item-${graph.id}` : "entry";
  const mode = graph.requireEntry ? "cjs" : "mjs";
  const style = provider.buildStyle;
  const esmSh = style === "esm-sh" || style === "esm-sh-build";
  // Auto mode selects a build for a browser build only.
  const browserBuild = graph.platform === "browser";
  // A provider that builds the import chooses the entry, so the plugin requests its package URL.
  // No provider has a build for require(). The app's own file requires the package here, so the
  // package is shared, and the require() gets a CommonJS view of the build that an import gets.
  // So the entry is the same module for both, and the view hands on its named exports.
  const providerBuilt = {
    raw: false,
    "esm-sh": browserBuild,
    "esm-sh-build": true,
    "jsdelivr-esm": true,
    "jsdelivr-auto": browserBuild,
    "unpkg-esm": true,
  }[style];
  // esm.unpkg.com builds packages; their manifests and published files come from unpkg.com.
  const publishedBase = style === "unpkg-esm" ? "https://unpkg.com" : provider.base;
  // Every request gets its exact version first. The manifest of a tag reports this version, at
  // the tag's own path, and every module ID then names it: a build URL and a published file.
  const floating = !/^\d+\.\d+\.\d+/u.test(graph.version);
  const exactVersion = floating ? "9.8.7" : graph.version;
  const root = `${publishedBase}/${name}@${exactVersion}`;
  // A build needs the manifest only to turn a tag into an exact version. Published files need
  // it for the entry too, and the answer to a tag also serves the exact version: one request.
  const readsManifest = providerBuilt ? floating : true;
  // Every esm.sh build URL names a target, which comes from esbuild's platform.
  const esmShQuery = graph.platform === "node" ? "?target=node" : "?target=es2022";
  const providerSuffix = style === "unpkg-esm" ? "?target=es2022" : esmSh ? esmShQuery : "/+esm";
  const builtRoot = providerBuilt ? `${provider.base}/${name}@${exactVersion}` : root;
  const entryUrl = providerBuilt
    ? `${builtRoot}${subpath}${providerSuffix}`
    : `${root}/dist/${entryName}.${mode}`;
  const finalUrl = graph.redirect
    ? `${builtRoot}/resolved/${entryName}.${mode}?redirect=1`
    : entryUrl;
  // esm.sh serves a published file only with ?raw. The modules name each other without it, so
  // the plugin must add it to every file URL, also after a redirect and with another query.
  const served = esmSh && !providerBuilt ? withPublishedFileMark : (url: string) => url;

  // An esm.sh build keeps its files under a target directory, and its package URL names them by
  // root-relative path. Any other root-relative package path in an esm.sh build is a package
  // request, which the plugin plans again, so the chunks must be build output to stay as written.
  const esmShBuild = esmSh && providerBuilt;
  const chunkBase = esmShBuild ? `${builtRoot}/es2022/` : finalUrl;
  const urls = graph.nodes.map((node, index) => {
    const file = `chunk-${index}.${node.commonJs ? "cjs" : "mjs"}`;
    const url = new URL(`./${file}`, chunkBase);
    if (node.query) url.searchParams.append("flavor", `${graph.id}//${index}`);
    return url;
  });
  const firstUrl = urls[0];
  if (!firstUrl) throw new Error("Generated graph must have at least one module");
  const firstPath = JSON.stringify(
    importPath(firstUrl, esmShBuild || (graph.nodes[0]?.rootRelative ?? false)),
  );
  const entryCommonJs = graph.requireEntry && !providerBuilt;
  const source = entryCommonJs
    ? `exports.walk = require(${firstPath}).walk;`
    : `export { walk } from ${firstPath};`;
  const routes: Route[] = [];
  if (readsManifest) {
    routes.push(
      cdnManifest(`${publishedBase}/${name}@${graph.version}/package.json`, {
        name,
        version: exactVersion,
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
    routes.push({
      url: served(entryUrl),
      response: () => HttpResponse.redirect(served(finalUrl), 302),
    });
  }
  routes.push(cdnBody(served(finalUrl), source));
  for (const [index, url] of urls.entries())
    routes.push(cdnBody(served(url.href), generatedModule(index, graph, urls)));
  const input = graph.requireEntry
    ? `export const actual = require(${JSON.stringify(specifier)}).walk(new Set());`
    : `import { walk } from ${JSON.stringify(specifier)}; export const actual = walk(new Set());`;
  return { routes, input, total: graph.nodes.reduce((sum, node) => sum + node.value, 0) };
}
