import { testProviderGraphs } from "./provider-property";

testProviderGraphs([
  { label: "UNPKG raw", base: "https://unpkg.com", options: { cdn: "unpkg" }, buildStyle: "raw" },
  {
    label: "esm.unpkg.com",
    base: "https://esm.unpkg.com",
    options: { cdn: "unpkg", mode: "cdn-build", build: { target: "es2022" } },
    buildStyle: "unpkg-esm",
  },
]);
