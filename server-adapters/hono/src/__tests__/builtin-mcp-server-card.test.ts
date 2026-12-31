import { serve } from '@hono/node-server';
import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { MastraServer } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'Hono built-in MCP Server Card',
  startServer: async (mastra, options) => {
    const app = new Hono();
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      const strict = cors({ origin });
      // The app's CORS skips the public card, which sends its own wildcard CORS headers.
      app.use('*', (c, next) => (c.req.path === skipPath ? next() : strict(c, next)));
    }
    await new MastraServer({ app, mastra }).init();
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Failed to get server address');
    return {
      url: `http://localhost:${address.port}`,
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
  },
});
