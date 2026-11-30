import fastifyCors from '@fastify/cors';
import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import Fastify from 'fastify';

import { MastraServer } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'Fastify built-in MCP Server Card',
  startServer: async (mastra, options) => {
    const app = Fastify({ logger: false });
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      // The app's CORS skips the public card, which sends its own wildcard CORS headers.
      await app.register(fastifyCors, {
        delegator: (request, callback) =>
          callback(null, request.url.split('?')[0] === skipPath ? { origin: false } : { origin }),
      });
    }
    await new MastraServer({ app, mastra }).init();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    return { url: address.replace('127.0.0.1', 'localhost'), close: () => app.close() };
  },
});
