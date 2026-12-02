import { useCdnHttp } from "./cdn-http";
import { describePackageExports } from "./package-exports-cases";

const serve = useCdnHttp();

describePackageExports(
  "UNPKG package exports",
  {
    base: "https://unpkg.com",
    options: { cdn: "unpkg" },
  },
  serve,
);
