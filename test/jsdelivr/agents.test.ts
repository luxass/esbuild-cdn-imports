import { assert, describe, expect, it } from "vitest";
import { buildWithCDN } from "../__utils";

describe("jsdelivr: agents", () => {
  it("resolve agents with the jsDelivr build", async () => {
    const { result } = await buildWithCDN(
      "test/fixtures/agents",
      {
        cdn: "jsdelivr",
        fileName: "agents.ts",
        allowWarnings: true,
      },
    );

    assert(result.outputFiles, "outputFiles should be defined");
    const outputText = result.outputFiles[0].text;

    // jsDelivr answers the build of `agents/mcp` with a stub that throws. In `auto` mode the
    // plugin now loads the published files in place of that build, so the bundle has no stub.
    expect(outputText).not.toContain("throw new Error('Failed to bundle");
  });

  it("resolve agents with published files", async () => {
    const { result } = await buildWithCDN(
      "test/fixtures/agents",
      {
        cdn: "jsdelivr",
        fileName: "agents.ts",
        mode: "published",
        allowWarnings: true,
        esbuildOptions: {
          write: false,
          external: [
            "cloudflare:workers",
          ],
        },
      },
    );

    assert(result.outputFiles, "outputFiles should be defined");
    const outputText = result.outputFiles[0].text;
    expect(outputText).not.toContain("throw new Error('Failed to bundle");
  });
});
