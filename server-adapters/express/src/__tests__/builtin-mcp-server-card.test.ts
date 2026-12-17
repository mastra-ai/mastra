import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import cors from 'cors';
import express from 'express';

import { MastraServer } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'Express built-in MCP Server Card',
  startServer: async (mastra, options) => {
    const app = express();
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      const strict = cors({ origin });
      // The app's CORS skips the public card, which sends its own wildcard CORS headers.
      app.use((req, res, next) => (req.path === skipPath ? next() : strict(req, res, next)));
    }
    app.use(express.json());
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
