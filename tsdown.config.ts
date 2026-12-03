import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts"],
  platform: "node",
  target: "node22",
  format: ["cjs", "esm"],
  fixedExtension: true,
  clean: true,
  dts: true,
  treeshake: true,
});
