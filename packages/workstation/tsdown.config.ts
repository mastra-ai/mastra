import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  fixedExtension: false,
  dts: { sourcemap: false },
  // Published packages ship no JS source maps (see e2e-tests/pkg-outputs/bundle.test.ts).
  sourcemap: false,
  clean: true,
  deps: {
    // Only the local test fixtures (src/test-*.ts) import these; the published entry does not.
    alwaysBundle: ['@mastra/core', '@mastra/memory', '@mastra/hono', '@internal/ai-sdk-v5'],
  },
});
