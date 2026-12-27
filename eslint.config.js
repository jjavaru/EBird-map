import js from "@eslint/js";
import globals from "globals";

export default [
  { ignores: ["node_modules/", ".vercel/", "coverage/"] },
  js.configs.recommended,
  {
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      eqeqeq: ["error", "smart"],
      "no-var": "error",
      "prefer-const": "error",
    },
  },
  // Server: Vercel functions, shared lib, dev server, tests
  {
    files: ["api/**/*.js", "lib/**/*.js", "test/**/*.js", "*.mjs", "eslint.config.js"],
    languageOptions: { globals: globals.node },
  },
  // Browser
  {
    files: ["js/**/*.js", "demo-data.js"],
    languageOptions: { globals: { ...globals.browser, maplibregl: "readonly" } },
  },
  {
    files: ["sw.js"],
    languageOptions: { sourceType: "script", globals: globals.serviceworker },
  },
];
