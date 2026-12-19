// Run from the repository root; workspace aliases resolve packages from source.
import { defineConfig } from '@internal/lint/vitest';

export default defineConfig({
  test: { include: ['examples/knowledge-brief/src/brief.test.ts'], testTimeout: 30000 },
});
