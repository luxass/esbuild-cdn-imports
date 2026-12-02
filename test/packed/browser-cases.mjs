const preact = {
  versions: { preact: "10.26.9" },
  source: `
    import { h, render } from "preact";
    import { useMemo, useState } from "preact/hooks";
    // The test component renders no DOM, but Preact expects a document global.
    globalThis.document = {};
    const container = { childNodes: [], firstChild: null };
    const observed = [];
    function App({ increment }) {
      const [count] = useState(4);
      observed.push(useMemo(() => count + increment, [increment]));
      return null;
    }
    render(h(App, { increment: 3 }), container);
    render(h(App, { increment: 5 }), container);
    globalThis.smokeResult = observed.join(",");
  `,
  expected: "7,9",
};

const zod = {
  versions: { zod: "3.24.2" },
  source: `
    import { z } from "zod";
    const schema = z.object({ count: z.coerce.number().int().positive() });
    globalThis.smokeResult = [
      schema.parse({ count: "42" }).count,
      schema.safeParse({ count: "-2" }).success,
    ];
  `,
  expected: [42, false],
};

const vue = {
  versions: { "@vue/reactivity": "3.5.13", "@vue/shared": "3.5.13" },
  source: `
    import { computed, effect, ref } from "@vue/reactivity";
    const count = ref(3);
    const doubled = computed(() => count.value * 2);
    const observed = [];
    effect(() => observed.push(doubled.value));
    count.value = 7;
    globalThis.smokeResult = observed;
  `,
  expected: [6, 14],
};

const dequal = {
  versions: { dequal: "2.0.3" },
  source: `
    import { dequal } from "dequal/lite";
    const first = { list: [1, { value: "a" }], ok: true };
    const equal = { ok: true, list: [1, { value: "a" }] };
    const different = { ok: true, list: [1, { value: "b" }] };
    globalThis.smokeResult = [dequal(first, equal), dequal(first, different)];
  `,
  expected: [true, false],
};

export const browserCases = [
  ...["esm", "jsdelivr-esm", "unpkg-raw"].flatMap((provider) =>
    Object.entries({ preact, zod, vue, dequal }).map(([name, fixture]) => ({
      id: `${provider}-browser-${name}`,
      provider,
      ...fixture,
      ...(name === "preact" && provider === "jsdelivr-esm"
        ? {
            inputs: [/preact@10\.26\.9\/\+esm$/u],
            uniqueInputs: [/preact@10\.26\.9(?:\/dist\/preact\.module\.js(?:\/\+esm)?|\/\+esm)$/u],
            forbiddenRequests: [/preact@10\.26\.9\/dist\/preact\.module\.js\/\+esm$/u],
          }
        : {}),
    })),
  ),
  {
    id: "jsdelivr-esm-browser-preact-canonical-url",
    provider: "jsdelivr-esm",
    ...preact,
    source: preact.source.replace(
      'from "preact"',
      'from "https://cdn.jsdelivr.net/npm/preact@10.26.9/+esm"',
    ),
    inputs: [/preact@10\.26\.9\/\+esm$/u],
    excludedInputs: [/preact@10\.26\.9\/dist\/preact\.module\.js(?:\/\+esm)?$/u],
  },
  {
    id: "esm-browser-zod-query",
    provider: "esm",
    ...zod,
    requiredRequests: [
      /^https:\/\/esm\.sh\/zod@3\.24\.2\?(?=[^#]*\btarget=es2022\b)(?=[^#]*\bconditions=browser\b)/u,
    ],
    pluginOptions: {
      cdnOptions: { cdn: "esm", esbuild: { target: "es2022", conditions: ["browser"] } },
    },
  },
];
