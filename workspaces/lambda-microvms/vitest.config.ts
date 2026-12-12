import { defineConfig } from '@internal/lint/vitest';

// The fake control plane runs each VM's sandboxd on this host, and a sandbox's own files (/tmp/.mastra-mounts,
// /tmp/.mastra-volumes/) sit at fixed paths in its VM, so here every test file's VMs share them. A start in any
// file reconciles its mounts against those markers, so the tests that mount run after the rest, on their own.
const MOUNTS = 'src/sandbox/mounts.test.ts';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['dotenv/config'],
    testTimeout: 60000,
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['src/**/*.test.ts', 'src/**/*.integration.test.ts'],
          exclude: [MOUNTS],
          sequence: { groupOrder: 0 },
        },
      },
      { extends: true, test: { name: 'mounts', include: [MOUNTS], sequence: { groupOrder: 1 } } },
    ],
  },
});
