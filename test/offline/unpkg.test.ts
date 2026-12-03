import { describePackageExports } from "./package-exports-cases";

describePackageExports("UNPKG package exports", {
  base: "https://unpkg.com",
  options: { cdn: "unpkg" },
});
