import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { environment: 'node', include: ['src/storage/domains/knowledge/**/*.test.ts'], fileParallelism: false } });
