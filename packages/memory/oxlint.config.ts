import { defineConfig } from 'oxlint';
import rootConfig from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  ignorePatterns: ['src/**/explorations/**'],
  overrides: [
    {
      // Test files share one module cache (`isolate: false` in vitest.config.ts), so a mock of the AI SDK
      // stays in place for the files that run after it.
      files: ['src/**/*.test.ts'],
      rules: {
        'mastra/restricted-syntax': [
          'error',
          {
            selector:
              "CallExpression[callee.object.name='vi'][callee.property.name=/^(mock|doMock)$/]:matches([arguments.0.value=/^@internal.ai-/], [arguments.0.source.value=/^@internal.ai-/])",
            message:
              'This mock leaks into other test files. Pass a fake model or embedder instead; the real SDK then makes no network calls.',
          },
        ],
      },
    },
    {
      // Linted without type information until now (ESLint's disableTypeChecked).
      files: ['integration-tests/**/*', 'scripts/**/*'],
      rules: { 'typescript/no-floating-promises': 'off', 'typescript/no-misused-promises': 'off' },
    },
  ],
});
