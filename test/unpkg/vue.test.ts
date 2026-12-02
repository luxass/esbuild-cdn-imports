import { it } from "vitest";

import { assertVueFixture } from "../vue-fixture";

it.each(["browser", "node"] as const)(
  "runs the pinned Vue fixture via UNPKG for %s",
  async (platform) => {
    await assertVueFixture("unpkg", "https://unpkg.com", platform);
  },
);
