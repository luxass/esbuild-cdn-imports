import { it } from "vitest";

import { assertZodFixture } from "../zod-fixture";

it("runs the Zod fixture with a raw UNPKG export condition", async () => {
  await assertZodFixture({ cdn: "unpkg", conditions: ["browser"] }, "https://unpkg.com", "browser");
});

it.skipIf(process.env.TEST_ESM_UNPKG !== "1")(
  "runs the Zod fixture through the transformed UNPKG Node target",
  async () => {
    await assertZodFixture(
      { cdn: "unpkg", esm: { target: "node" } },
      "https://esm.unpkg.com",
      "node",
    );
  },
);
