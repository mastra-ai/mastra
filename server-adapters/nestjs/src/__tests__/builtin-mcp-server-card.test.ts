import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import { Test } from '@nestjs/testing';

import { MastraModule } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'NestJS built-in MCP Server Card',
  startServer: async (mastra, options) => {
    const moduleRef = await Test.createTestingModule({ imports: [MastraModule.register({ mastra })] }).compile();
    const app = moduleRef.createNestApplication();
    if (options?.cors) {
      const { origin, skipPath } = options.cors;
      // The app's CORS skips the public card, which sends its own wildcard CORS headers.
      app.enableCors((request: { url: string }, callback: (error: Error | null, options: object) => void) =>
        callback(null, request.url.split('?')[0] === skipPath ? { origin: false } : { origin }),
      );
    }
    await app.listen(0);
    const { port } = app.getHttpServer().address() as { port: number };
    return { url: `http://localhost:${port}`, close: () => app.close() };
  },
});
