import { testProviderGraphs } from "./provider-property";

testProviderGraphs([
  {
    label: "jsDelivr raw",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", mode: "published" },
    buildStyle: "raw",
  },
  {
    // The graphs build for the browser and for Node, and auto mode selects published files
    // for Node, so the build is requested explicitly.
    label: "jsDelivr +esm",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr", mode: "cdn-build" },
    buildStyle: "jsdelivr-esm",
  },
  {
    label: "jsDelivr auto",
    base: "https://cdn.jsdelivr.net/npm",
    options: { cdn: "jsdelivr" },
    buildStyle: "jsdelivr-auto",
  },
]);
