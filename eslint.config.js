import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/*.js',
      '**/*.mjs',
      '!e2e/**/*.mjs',
      '**/*.cjs',
      '**/*.d.ts',
      '**/*.d.mts',
    ],
  },
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        // Type-aware linting resolves each package's tsconfig (src + test);
        // root config files outside a tsconfig share the base compiler options.
        projectService: {
          allowDefaultProject: [
            'playwright.config.ts',
            'vitest.setup.ts',
            'packages/core/vitest.config.ts',
            'packages/protocol/vitest.config.ts',
            'packages/server/vitest.config.ts',
            'packages/cli/vitest.config.ts',
          ],
          defaultProject: 'tsconfig.base.json',
        },
        tsconfigRootDir: import.meta.dirname,
        ecmaFeatures: { jsx: true },
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      // Explicit async-correctness contract (also enabled by recommendedTypeChecked).
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // Port methods and test doubles legitimately use sync-shaped async
      // callbacks and detached interface methods; these two rules conflict
      // with those documented signatures.
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  {
    // E2E fixture scripts are plain ESM (.mjs) without a checkJs tsconfig;
    // lint them with the non-type-aware recommended rules.
    files: ['e2e/**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
);
