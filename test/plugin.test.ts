import { build } from "esbuild";
import { it, expect, vi } from "vitest";
import { CDNImports } from "../src/index";

it("bundles an explicit remote module using esbuild", async () => {
  const fetchModule = vi.fn(async () => new Response("export const value = 42;"));
  vi.stubGlobal("fetch", fetchModule);
  try {
    const result = await build({
      stdin: { contents: 'export { value } from "https://example.test/entry.js";' },
      bundle: true,
      write: false,
      format: "esm",
      plugins: [CDNImports()],
    });
    expect(result.outputFiles[0]?.text).toContain("42");
    expect(fetchModule).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
