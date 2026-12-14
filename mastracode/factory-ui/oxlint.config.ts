import { recommended } from '@mastra/playground-ui/oxlint';
import { defineConfig } from 'oxlint';
import rootConfig from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig, recommended],
  // This package did not previously run lint; adopt assertion checks without an unrelated lint migration.
  rules: {
    // TODO(enable): 171 hits, separate cleanup.
    'playground-ui/no-ds-class-override': 'off',
    'mastra/import-order': 'off',
    'typescript/no-unnecessary-type-assertion': 'error',
    'typescript/no-unnecessary-template-expression': 'error',
    'typescript/no-unnecessary-type-arguments': 'error',
    'typescript/no-unnecessary-type-parameters': 'error',
    'mastra/sentence-case-labels': 'error',
  },
  overrides: [
    {
      // Sign-in sits outside the app shell, so no PageLayout frames it.
      files: ['src/ui/pages/SignInPage.tsx'],
      rules: { 'playground-ui/no-page-width': 'off' },
    },
    {
      // Outside pages, a centred max-w-* column is a reading measure inside a panel (onboarding, dialog).
      files: ['**/*'],
      excludeFiles: ['src/ui/pages/**'],
      rules: { 'playground-ui/no-page-width': 'off' },
    },
    {
      files: ['**/*.{ts,tsx}'],
      rules: { 'typescript/no-floating-promises': 'off', 'typescript/no-misused-promises': 'off' },
    },
    {
      // Test stubs aren't UI people see.
      files: ['src/**/*.{test,spec}.*', 'src/**/*.stories.*', 'src/**/__tests__/**'],
      rules: { 'mastra/sentence-case-labels': 'off' },
    },
  ],
});
