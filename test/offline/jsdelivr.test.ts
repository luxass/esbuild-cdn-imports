import { describePackageExports } from "./package-exports-cases";

describePackageExports("jsDelivr transformed import and raw require", {
  base: "https://cdn.jsdelivr.net/npm",
  options: { cdn: "jsdelivr" },
  transformedImports: true,
});

describePackageExports("jsDelivr raw packages", {
  base: "https://cdn.jsdelivr.net/npm",
  options: { cdn: "jsdelivr", useJsdelivrEsm: false },
});
