import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({ test: { name: 'unit:packages/workstation', environment: 'node' } });
