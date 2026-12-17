import { createObservabilityReaderTestSuite } from '@mastra/server-adapters-test-suite';
import Fastify from 'fastify';

import { MastraServer } from '../index';

createObservabilityReaderTestSuite({
  startServer: async mastra => {
    const app = Fastify({ logger: false });
    await new MastraServer({ app, mastra }).init();
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
    return { url, close: () => app.close() };
  },
});
