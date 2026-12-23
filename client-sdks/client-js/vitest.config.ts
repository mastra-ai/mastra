import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: {
    name: 'unit:client-sdks/client-js',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    typecheck: {
      enabled: true,
      include: [
        'type-tests/thread-query.test-d.ts',
        'type-tests/trace-page.test-d.ts',
        'type-tests/deletion.test-d.ts',
        'type-tests/request-context.test-d.ts',
        'type-tests/generate-legacy.test-d.ts',
        'type-tests/submit-experiment-result.test-d.ts',
        'type-tests/agents-list.test-d.ts',
        'type-tests/session-activity.test-d.ts',
      ],
      tsconfig: './type-tests/tsconfig.thread-query.json',
    },
  },
});
