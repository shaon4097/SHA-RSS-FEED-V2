// ESLint: the rules the TypeScript compiler cannot express on its own.
// `npm run lint` must report 0 problems; VS Code shows each one as you type.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

/** No exceptions anywhere: failures travel as Result values (src/core/result.ts). */
const NO_EXCEPTIONS = [
  {
    selector: "TryStatement",
    message: "No try/catch. Return a Result; wrap a throwing platform call with capture() (src/core/capture.ts).",
  },
  { selector: "ThrowStatement", message: "No throw. Return err(appError(...)) instead." },
  {
    selector: "CallExpression[callee.property.name='catch']",
    message: "No .catch(). Use capture()/settle() so the failure becomes a Result.",
  },
  {
    selector: "NewExpression[callee.name='Promise'] > :function[params.length>1]",
    message: "A promise here only resolves, with a Result. Never reject.",
  },
];

/** Layers: a folder may import only from the folders below it (README of this repo, "Layers"). */
const layer = (files, forbidden) => ({
  files,
  rules: {
    "no-restricted-imports": [
      "error",
      {
        patterns: forbidden.map((name) => ({
          group: [`**/${name}/**`, `**/${name}`],
          message: `This layer may not import from ${name}/ (imports go downwards only).`,
        })),
      },
    ],
  },
});

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/.venv/**", "**/venv/**", "**/dist/**", "dist-server/**", "parser-share/**", "tools/**", "eslint.config.js"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.server.json", "./packages/fsm/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-restricted-syntax": ["error", ...NO_EXCEPTIONS],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "@typescript-eslint/no-floating-promises": [
        "error",
        { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test", "it", "describe"] }] },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: true },
      ],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      eqeqeq: "error",
      "prefer-const": "error",
    },
  },
  {
    files: ["app.ts", "server.ts", "src/**/*.ts", "scripts/**/*.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "Promise",
          property: "reject",
          message: "Production Promises must not reject; return a Result and capture external failures.",
        },
      ],
    },
  },
  layer(["src/core/**/*.ts"], ["config", "parser", "feed", "db", "api", "ui", "server"]),
  layer(["src/config/settings.ts"], ["parser", "feed", "db", "api", "ui"]),
  layer(["src/parser/**/*.ts"], ["feed", "db", "api", "ui"]),
  layer(["src/db/**/*.ts"], ["ui"]),
  layer(["src/feed/**/*.ts"], ["ui"]),
);
