import { useCdnHttp } from "./cdn-http";
import { describePackageExports } from "./package-exports-cases";

const serve = useCdnHttp();

describePackageExports(
  "esm.sh package exports",
  {
    base: "https://esm.sh",
    options: { cdn: "esm" },
    publishedFileQuery: "?raw=true",
    providerBuilds: {
      // Every esm.sh build URL names a target: es2022 for the import cases, which build for
      // the browser. The require cases load published files, which esm.sh serves with ?raw.
      suffix: "",
      pinsExactVersion: false,
      browserPlatformQuery: "?target=es2022",
    },
  },
  serve,
);
