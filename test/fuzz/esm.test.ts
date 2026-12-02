import { testProviderGraphs } from "./provider-property";

testProviderGraphs([
  { label: "esm.sh", base: "https://esm.sh", options: { cdn: "esm" }, buildStyle: "esm-sh" },
]);
