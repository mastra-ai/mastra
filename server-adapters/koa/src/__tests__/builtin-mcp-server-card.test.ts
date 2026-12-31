import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import koaCors from '@koa/cors';
import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import Koa from 'koa';
import bodyParser from 'koa-bodyparser';

import { MastraServer } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'Koa built-in MCP Server Card',
  startServer: async (mastra, options) => {
    const app = new Koa();
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      const strict = koaCors({ origin });
      // The app's CORS skips the public card, which sends its own wildcard CORS headers.
      app.use((ctx, next) => (ctx.path === skipPath ? next() : strict(ctx, next)));
    }
    app.use(bodyParser());
    await new MastraServer({ app, mastra }).init();
    const server: Server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://localhost:${port}`,
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
  },
});
