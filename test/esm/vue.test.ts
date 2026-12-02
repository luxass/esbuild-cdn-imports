import { it } from "vitest";

import { assertVueFixture } from "../vue-fixture";

it.each(["browser", "node"] as const)(
  "runs the pinned Vue fixture via esm.sh for %s",
  async (platform) => {
    await assertVueFixture("esm", "https://esm.sh", platform);
  },
);
