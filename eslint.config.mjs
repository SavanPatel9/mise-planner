// Flat config for the whole workspace. Kept as .mjs because the root
// package.json is CJS.
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import { reactRefresh } from "eslint-plugin-react-refresh";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/dist/",
    "**/node_modules/",
    "**/coverage/",
    // Prisma generates into node_modules/.prisma (already ignored above); this
    // covers a future `output` that points back inside apps/db.
    "apps/db/prisma/generated/",
  ]),

  {
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    extends: [js.configs.recommended],
  },

  // Type-aware rules, TypeScript only. `projectService` resolves each file to
  // its nearest tsconfig.json: apps/api, apps/web (which also include their
  // vite/vitest configs), apps/db, packages/shared, and api/ for the Vercel
  // entry. Two root-level files sit outside every tsconfig:
  //  - apps/db/prisma.config.ts — apps/db emits with `rootDir: "src"`, so it
  //    can't be included there; it gets the service's default project instead.
  //  - eslint.config.mjs — plain JS, linted by the untyped JS rules above and
  //    never handed to the type-aware rules.
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["apps/db/prisma.config.ts"],
          // The built-in default project resolves neither `node:` builtins
          // nor package `exports`; the base config does.
          defaultProject: "tsconfig.base.json",
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  {
    files: [
      "api/**/*.ts",
      "apps/api/**/*.ts",
      "apps/db/**/*.ts",
      "packages/shared/**/*.ts",
    ],
    languageOptions: { globals: globals.node },
  },

  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
  },

  {
    files: ["apps/web/**/*.{ts,tsx}"],
    extends: [
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite(),
      jsxA11y.flatConfigs.recommended,
    ],
    rules: {
      // Absent from jsx-a11y's recommended set; aria-hidden on a focusable
      // element still traps keyboard/AT focus, so flag it explicitly.
      "jsx-a11y/no-aria-hidden-on-focusable": "error",
    },
  },

  // Test files trade some type-aware strictness for readable doubles. Each rule
  // here fires only on a deliberate test idiom, never on shipped code:
  {
    files: ["**/*.test.{ts,tsx}"],
    rules: {
      // supertest's `response.body` and vitest's `mock.calls` are typed `any`;
      // assertions read straight off them.
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // Doubles are `async` to match the signature they stand in for.
      "@typescript-eslint/require-await": "off",
      // Fetch doubles stringify `RequestInfo | URL` and `BodyInit` to inspect
      // them; the tests only ever pass strings.
      "@typescript-eslint/no-base-to-string": "off",
      // Error-handler tests throw non-Error values on purpose.
      "@typescript-eslint/only-throw-error": "off",
      // A prototype method is saved and restored around a stub.
      "@typescript-eslint/unbound-method": "off",
    },
  },

  // Last: turns off every rule Prettier owns.
  prettier,
]);
