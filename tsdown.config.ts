import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts"],
  format: ["cjs", "esm"],
  fixedExtension: true,
  clean: true,
  dts: true,
  target: "node22",
});
