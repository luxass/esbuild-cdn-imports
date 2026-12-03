import { it } from "vitest";

import { assertZodFixture } from "../zod-fixture";

it("runs the Zod fixture with an explicit esm.sh browser target", async () => {
  await assertZodFixture(
    { cdn: "esm", build: { target: "es2022", conditions: ["browser"] } },
    "https://esm.sh/zod@3.24.2?",
    "browser",
  );
});
