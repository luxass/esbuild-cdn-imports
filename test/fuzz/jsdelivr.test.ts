import { testProviderGraphs } from "./provider-property";

testProviderGraphs([
  {
    label: "jsDelivr raw",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", useJsdelivrEsm: false },
    buildStyle: "raw",
  },
  {
    label: "jsDelivr +esm",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr" },
    buildStyle: "jsdelivr-esm",
  },
]);
