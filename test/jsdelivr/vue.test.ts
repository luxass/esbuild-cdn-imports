import { it } from "vitest";

import { assertVueFixture } from "../vue-fixture";

it.each(["cdn-build", "published"] as const)(
  "runs the pinned Vue fixture via jsDelivr (mode=%s)",
  async (mode) => {
    await assertVueFixture("jsdelivr", "https://cdn.jsdelivr.net/npm", "browser", mode);
  },
);
