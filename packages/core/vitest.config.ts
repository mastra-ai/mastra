import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from '@internal/lint/vitest';
import {
  countDurableAgents,
  durableTestsWithoutDurableAgent,
  otherStorageVersion,
} from './vitest.durable-storage-version';
import { isolatedTestFiles } from './vitest.isolated-tests';

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'));

const unitEnv = {
  OPENROUTER_API_KEY: '',
  GOOGLE_GENERATIVE_AI_API_KEY: '',
  ANTHROPIC_API_KEY: '',
  OPENAI_API_KEY: '',
  // Short drain/poll/pacing waits in product code; see src/utils/test-waits.ts.
  MASTRA_TEST_FAST_WAITS: '1',
};

export default defineConfig({
  define: {
    __MASTRA_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      '@internal/workflow-test-utils': path.resolve(__dirname, '../../workflows/_test-utils/src'),
    },
  },
  test: {
    projects: [
      {
        define: {
          __MASTRA_VERSION__: JSON.stringify(pkg.version),
        },
        resolve: {
          alias: {
            '@internal/workflow-test-utils': path.resolve(__dirname, '../../workflows/_test-utils/src'),
          },
        },
        plugins: [countDurableAgents],
        test: {
          name: 'unit:packages/core',
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.e2e.test.ts', ...isolatedTestFiles],
          globalSetup: [path.resolve(__dirname, 'vitest.registry-guard-global.ts')],
          setupFiles: [
            '@internal/test-utils/setup',
            path.resolve(__dirname, 'vitest.no-isolate-setup.ts'),
            path.resolve(__dirname, 'vitest.registry-guard-setup.ts'),
            path.resolve(__dirname, 'vitest.durable-storage-version-setup.ts'),
          ],
          // Files share their worker's module cache, which removes most of the import cost.
          // Files that touch process-wide state run in the isolated project below; see the header of
          // vitest.isolated-tests.ts before adding a test that mocks modules or sets env at import.
          // A failure here can come from an earlier file in the same worker: rerun the named file
          // alone, then with --sequence.shuffle.files, before blaming it.
          isolate: false,
          testTimeout: 120000,
          env: unitEnv,
        },
      },
      {
        define: {
          __MASTRA_VERSION__: JSON.stringify(pkg.version),
        },
        resolve: {
          alias: {
            '@internal/workflow-test-utils': path.resolve(__dirname, '../../workflows/_test-utils/src'),
          },
        },
        plugins: [countDurableAgents],
        test: {
          name: 'unit:packages/core-isolated',
          environment: 'node',
          include: isolatedTestFiles,
          globalSetup: [path.resolve(__dirname, 'vitest.registry-guard-global.ts')],
          setupFiles: [
            '@internal/test-utils/setup',
            path.resolve(__dirname, 'vitest.registry-guard-setup.ts'),
            path.resolve(__dirname, 'vitest.durable-storage-version-setup.ts'),
          ],
          testTimeout: 120000,
          env: unitEnv,
        },
      },
      {
        define: {
          __MASTRA_VERSION__: JSON.stringify(pkg.version),
        },
        resolve: {
          alias: {
            '@internal/workflow-test-utils': path.resolve(__dirname, '../../workflows/_test-utils/src'),
          },
        },
        // The second durable agent pass; see vitest.durable-storage-version.ts.
        plugins: [otherStorageVersion],
        test: {
          name: 'unit:packages/core:durable-other-storage-version',
          environment: 'node',
          // The background lifecycle scenarios drive DurableAgent through the durable and evented engines.
          include: [
            'src/agent/durable/**/*.test.ts',
            'src/loop/test-utils/aimock/scenarios/background-task-lifecycle.scenario.test.ts',
          ],
          exclude: ['src/**/*.e2e.test.ts', ...durableTestsWithoutDurableAgent],
          setupFiles: ['@internal/test-utils/setup'],
          testTimeout: 120000,
          env: {
            OPENROUTER_API_KEY: '',
            GOOGLE_GENERATIVE_AI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            OPENAI_API_KEY: '',
          },
        },
      },
      {
        test: {
          name: 'e2e:packages/core',
          environment: 'node',
          include: ['src/**/*.e2e.test.ts'],
          setupFiles: ['@internal/test-utils/setup'],
          testTimeout: 120000,
          env: { MASTRA_TEST_REAL_RETRY_DELAYS: '1' },
        },
      },
      {
        test: {
          name: 'typecheck:packages/core',
          environment: 'node',
          include: [],
          typecheck: {
            enabled: true,
            include: ['src/**/*.test-d.ts'],
          },
        },
      },
    ],
  },
});
