import { cors } from '@elysiajs/cors';
import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import { Elysia } from 'elysia';

import { MastraServer } from '../index';
import { startElysiaServer } from './helpers';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'Elysia built-in MCP Server Card',
  corsPreflightEchoesOrigin: true,
  startServer: async (mastra, options) => {
    const app = new Elysia();
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      // @elysiajs/cors answers every preflight and can't skip a path, so it also accepts any origin for the card.
      app.use(cors({ origin: [origin, request => new URL(request.url).pathname === skipPath] }));
    }
    await new MastraServer({ app, mastra }).init();
    const { baseUrl, cleanup } = await startElysiaServer(app);
    return { url: baseUrl, close: cleanup };
  },
});
