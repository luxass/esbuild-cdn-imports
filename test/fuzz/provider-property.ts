import fc from "fast-check";
import { expect, it } from "vitest";

import { buildCdnCase, readCdnCaseValue } from "../offline/build-cdn-case";
import { useCdnHttp } from "../offline/cdn-http";
import { readCdnFuzzSettings } from "./fuzz-settings";
import type { GraphProvider } from "./package-graph";
import { materializeGraph, packageGraph } from "./package-graph";

/** Runs esbuild end to end against shrinkable, strictly matched CDN graphs. */
export function testProviderGraphs(providers: GraphProvider[]) {
  const serve = useCdnHttp();
  for (const provider of providers) {
    it(
      `${provider.label} preserves the result of a generated package graph`,
      { timeout: 180_000 },
      async () => {
        await fc.assert(
          fc.asyncProperty(packageGraph, async (graph) => {
            const { routes, input, total } = materializeGraph(provider, graph);
            try {
              serve(routes);
              const result = await buildCdnCase(input, provider.options, {
                platform: graph.platform,
              });
              const output = result.outputFiles?.[0]?.text ?? "";
              expect(readCdnCaseValue(output)).toBe(total);
              expect(
                Object.values(result.metafile?.outputs ?? {}).flatMap((file) => file.imports),
              ).toEqual([]);
            } finally {
              serve.verify();
            }
          }),
          readCdnFuzzSettings(),
        );
      },
    );
  }
}
