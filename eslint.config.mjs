// @ts-check
import eslint from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      "prettier/prettier": ["error", { endOfLine: "auto" }],
    },
  },
  {
    // D-036: a wallet company is known only to its own folder. Everything else asks WalletProviders or PRICE_FEED, so
    // the company can be replaced. The module that registers the companies is the one exception.
    files: ['src/**/*.ts'],
    ignores: [
      'src/modules/crypto/wallets/openxswitch/**',
      'src/modules/crypto/wallets/wallets.module.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/openxswitch', '**/openxswitch/**', '**/openxswitch-*', '**/openxswitch.*'],
              message:
                'OpenXSwitch code is imported by its adapter only. Use WalletProviders, or PRICE_FEED for prices.',
            },
          ],
        },
      ],
    },
  },
);
