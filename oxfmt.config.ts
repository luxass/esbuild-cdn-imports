import { defineConfig } from "oxfmt";

export default defineConfig({
  singleQuote: false,
  semi: true,
  sortPackageJson: true,
  sortImports: {
    groups: [
      ["type-import"],
      ["type-builtin", "value-builtin"],
      ["type-external", "value-external", "type-internal", "value-internal"],
      ["type-parent", "type-sibling", "type-index", "value-parent", "value-sibling", "value-index"],
      ["unknown"],
    ],
    newlinesBetween: true,
    order: "asc",
  },
  // Keep the existing provider tests and fixture packages unchanged in the tooling migration.
  ignorePatterns: [
    "dist/**",
    "pnpm-lock.yaml",
    "test/__utils.ts",
    "test/fixtures/**",
    "test/{esm,jsdelivr,unpkg}/{agents,react,vue-reactivity,zod}.test.ts",
  ],
});
