import { useCdnHttp } from "./cdn-http";
import { describePackageExports } from "./package-exports-cases";

const serve = useCdnHttp();

describePackageExports(
  "esm.sh package exports",
  {
    base: "https://esm.sh",
    options: { cdn: "esm" },
    providerBuilds: { kinds: "all", suffix: "", pinsExactVersion: false },
  },
  serve,
);
