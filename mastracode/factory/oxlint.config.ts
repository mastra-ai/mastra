import { defineConfig } from 'oxlint';
import rootConfig from '../../oxlint.config.ts';

export default defineConfig({
  extends: [rootConfig],
  overrides: [
    {
      // Linted without type information until now (ESLint's disableTypeChecked).
      files: ['**/*.{ts,tsx}'],
      rules: { 'typescript/no-floating-promises': 'off', 'typescript/no-misused-promises': 'off' },
    },
    {
      // Every chat platform runs on these files, so they can't depend on one.
      files: ['src/integrations/channels/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  './slack/**',
                  '**/channels/slack/**',
                  '**/integrations/slack/**',
                  '../slack/**',
                  '@mastra/slack',
                ],
                message:
                  'Shared channel code must not depend on a platform. Pass what it needs through ChannelPlatform.',
              },
            ],
          },
        ],
      },
    },
  ],
});
