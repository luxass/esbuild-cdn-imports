import { describePackageExports } from "./package-exports-cases";

describePackageExports("esm.sh package exports", {
  base: "https://esm.sh",
  options: { cdn: "esm" },
});
