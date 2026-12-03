import { defineConfig } from "oxlint";

export default defineConfig({
  options: {
    typeAware: true,
    typeCheck: true,
  },
  plugins: ["typescript", "unicorn", "oxc"],
  categories: {
    correctness: "error",
  },
  ignorePatterns: ["dist/**", "test/fixtures/**"],
});
