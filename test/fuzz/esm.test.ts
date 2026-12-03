import { testProviderGraphs } from "./provider-property";

testProviderGraphs([
  { label: "esm.sh", base: "https://esm.sh", options: { cdn: "esm" }, buildStyle: "esm-sh" },
  {
    // The graphs build for the browser and for Node, and auto mode selects published files
    // for Node, so the build is requested explicitly.
    label: "esm.sh build",
    base: "https://esm.sh",
    options: { cdn: "esm", mode: "cdn-build" },
    buildStyle: "esm-sh-build",
  },
]);
