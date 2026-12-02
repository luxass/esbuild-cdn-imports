import { it } from "vitest";

import { assertVueFixture } from "../vue-fixture";

it.each([true, false])(
  "runs the pinned Vue fixture via jsDelivr (transformed=%s)",
  async (transformed) => {
    await assertVueFixture("jsdelivr", "https://cdn.jsdelivr.net/npm", "browser", transformed);
  },
);
