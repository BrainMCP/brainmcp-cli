// Shared ESLint flat config for every non-React TypeScript workspace: the API, API Worker, MCP and
// CLI, the shared `packages/*` (types, db, clients, contracts, agent-config, capabilities,
// observability, brand), and the marketing site's TypeScript modules.
// It deliberately enables correctness rules only — floating/misused promises (Workers cancel
// un-awaited work after the response), unreachable code, accidental fallthrough, and unused
// imports/locals (tsconfig `noUnusedLocals` is off, so dead code otherwise accumulates) — not style.
// Prefix an intentionally unused binding with `_`.
// Each package's eslint.config.mjs passes its own `@eslint/js` and `typescript-eslint` modules so
// resolution stays inside that package.

// Files outside each package's tsconfig `include` (tests, one-off scripts, build stubs) are linted
// without type information.
const UNTYPED_FILES = ['**/*.test.ts', '**/*.test.mts', '**/testing/**/*.ts', 'scripts/**/*.ts', 'src/types/*-stub.ts'];

const CORRECTNESS_RULES = [
  'no-async-promise-executor',
  'no-cond-assign',
  'no-constant-binary-expression',
  'no-dupe-else-if',
  'no-dupe-keys',
  'no-duplicate-case',
  'no-empty-pattern',
  'no-fallthrough',
  'no-self-assign',
  'no-unreachable',
  'no-unsafe-finally',
  'no-unsafe-negation',
  'no-unsafe-optional-chaining',
  'use-isnan',
  'valid-typeof',
];

// Also imported by the Next.js apps' eslint.config.mjs (dashboard, admin) so every linted package
// applies the same unused-binding policy.
export const NO_UNUSED_VARS = [
  'error',
  {
    args: 'after-used',
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrors: 'none',
    ignoreRestSiblings: true,
    destructuredArrayIgnorePattern: '^_',
  },
];

/**
 * @param {{ js: typeof import('@eslint/js').default, tseslint: typeof import('typescript-eslint').default, tsconfigRootDir: string }} input
 */
export function nodePackageConfig({ js, tseslint, tsconfigRootDir }) {
  const correctnessRules = Object.fromEntries(
    CORRECTNESS_RULES.filter((name) => name in js.configs.recommended.rules).map((name) => [
      name,
      js.configs.recommended.rules[name],
    ]),
  );
  return tseslint.config(
    {
      ignores: ['dist/**', 'node_modules/**', '.wrangler/**', '**/*.d.ts', 'coverage/**'],
    },
    {
      // Source: type-aware promise rules plus the correctness subset.
      files: ['**/*.ts', '**/*.mts'],
      ignores: UNTYPED_FILES,
      extends: [tseslint.configs.base],
      languageOptions: {
        parserOptions: { projectService: true, tsconfigRootDir },
      },
      rules: {
        ...correctnessRules,
        '@typescript-eslint/await-thenable': 'error',
        '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }],
        '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
        '@typescript-eslint/no-unused-vars': NO_UNUSED_VARS,
      },
    },
    {
      // node:test `describe`/`it` also return promises the runner tracks, so these files get the
      // syntax-only correctness subset.
      files: UNTYPED_FILES,
      extends: [tseslint.configs.base],
      rules: {
        ...correctnessRules,
        '@typescript-eslint/no-unused-vars': NO_UNUSED_VARS,
      },
    },
  );
}
