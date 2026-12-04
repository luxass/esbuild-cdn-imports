import { it } from "vitest";

import { assertZodFixture } from "../zod-fixture";

// Version 3 removed the mode in which UNPKG selected the file for `?conditions=browser`. The
// plugin now selects the published file itself, with esbuild's `conditions`, and sends no query.
it("runs the Zod fixture from published UNPKG files with an esbuild export condition", async () => {
  await assertZodFixture(
    { cdn: "unpkg", mode: "published" },
    "https://unpkg.com/zod@3.24.2/",
    "browser",
    { conditions: ["browser"] },
  );
});

it("runs the Zod fixture through the transformed UNPKG Node target", async () => {
  await assertZodFixture(
    { cdn: "unpkg", mode: "cdn-build", build: { target: "node" } },
    "https://esm.unpkg.com/zod@3.24.2?",
    "node",
  );
});
