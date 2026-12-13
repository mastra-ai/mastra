import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({ test: { name: 'unit:vault-test-utils', include: ['src/**/*.test.ts'] } });
