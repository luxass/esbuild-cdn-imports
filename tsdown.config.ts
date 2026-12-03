import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts"],
  platform: "node",
  // Keep the published runtime support unchanged while modernizing the build tool.
  target: "node18",
  format: ["cjs", "esm"],
  fixedExtension: true,
  clean: true,
  dts: true,
  treeshake: true,
});
