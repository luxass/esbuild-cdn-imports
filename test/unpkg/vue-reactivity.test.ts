import { assert, describe, expect, it } from "vitest";
import { buildWithCDN } from "../__utils";

describe("unpkg: @vue/reactivity", () => {
  it("resolve @vue/reactivity", async () => {
    const { result } = await buildWithCDN(
      "test/fixtures/vue-reactivity",
      {
        cdn: "unpkg",
        fileName: "vue-reactivity.ts",
        esbuildOptions: { metafile: true },
      },
    );

    assert(result.outputFiles, "outputFiles should be defined");

    const outputText = result.outputFiles[0].text;

    expect(outputText).toMatch(
      /^\/\/ cdn-imports:https:\/\/unpkg.com\/@vue\/reactivity/gm,
    );

    expect(Object.keys(result.metafile?.inputs ?? {})).toEqual(expect.arrayContaining([
      expect.stringContaining("cdn-imports:https://unpkg.com/@vue/reactivity"),
      expect.stringContaining("cdn-imports:https://unpkg.com/@vue/shared"),
    ]));
  });

  it("resolve @vue/reactivity@3.1.5", async () => {
    const { result } = await buildWithCDN(
      "test/fixtures/vue-reactivity",
      {
        cdn: "unpkg",
        fileName: "vue-reactivity.ts",
        versions: {
          "@vue/reactivity": "3.1.5",
        },
        esbuildOptions: { metafile: true },
      },
    );

    assert(result.outputFiles, "outputFiles should be defined");
    const outputText = result.outputFiles[0].text;

    expect(outputText).toMatch(
      /^\/\/ cdn-imports:https:\/\/unpkg.com\/@vue\/reactivity@3\.1\.5/gm,
    );

    expect(Object.keys(result.metafile?.inputs ?? {})).toEqual(expect.arrayContaining([
      expect.stringContaining("cdn-imports:https://unpkg.com/@vue/reactivity@3.1.5"),
      expect.stringContaining("cdn-imports:https://unpkg.com/@vue/shared@3.1.5"),
    ]));
  });
});
