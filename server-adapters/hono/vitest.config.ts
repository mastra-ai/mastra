import { fileURLToPath } from 'node:url';
import { defineConfig } from '@internal/lint/vitest';

// `@mastra/server` loads its MCP Apps from `@mastra/mcp-apps-components`, an optional peer that the server's
// workspace doesn't install (see `pnpm-workspace.yaml`). Point its imports at this package's copy, so the MCP Apps
// tests serve the real apps. In source mode the workspace source resolver maps them to source instead.
const appsDist = fileURLToPath(new URL('./node_modules/@mastra/mcp-apps-components/dist/', import.meta.url));

const test = {
  // Several suites here start a real server with `@hono/node-server`'s `serve()`, which replaces
  // `globalThis.Request`/`Response`. Without isolation that replacement leaks into every other file
  // in the worker, so tests that spy on the `Request.prototype` (e.g. middleware-body-read) silently
  // stop counting calls and fail depending on worker packing.
  isolate: true,
  environment: 'node',
};

const appsAlias = process.env.MASTRA_TEST_DIST
  ? [{ find: /^@mastra\/mcp-apps-components\/(.+)$/, replacement: `${appsDist}$1.js` }]
  : [];

// The adapter supports Hono 4 and 5. The full suite runs on Hono 4; the suites that exercise the adapter's
// own use of Hono (routing, bodies, streaming, middleware, browser streaming) also run on Hono 5.
// `hono-v5` is an npm alias of `hono@5`; that project points every `hono` import at it.
export default defineConfig({
  test: {
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
    projects: [
      {
        test: { ...test, name: 'unit:server-adapters/hono', alias: appsAlias, include: ['src/**/*.test.ts'] },
      },
      {
        test: {
          ...test,
          name: 'unit:server-adapters/hono (hono 5)',
          alias: [...appsAlias, { find: /^hono(\/.*)?$/, replacement: 'hono-v5$1' }],
          env: { MASTRA_TEST_HONO_MAJOR: '5' },
          include: [
            'src/hono-version.test.ts',
            'src/browser-stream/**/*.test.ts',
            'src/__tests__/hono-adapter.test.ts',
            'src/__tests__/malformed-json.test.ts',
            'src/__tests__/middleware-body-read.test.ts',
            'src/__tests__/user-middleware.test.ts',
            'src/__tests__/custom-route-disconnect.test.ts',
            'src/__tests__/http-logging.test.ts',
            'src/__tests__/execution-context.test.ts',
            'src/__tests__/wait-until-title.test.ts',
            'src/__tests__/stream-disconnect-suite.test.ts',
            'src/__tests__/route-dispatch-parity.test.ts',
          ],
        },
      },
    ],
  },
});
