import { createBuiltinMCPServerCardTestSuite } from '@mastra/server-adapters-test-suite';
import { Test } from '@nestjs/testing';

import { MastraModule } from '../index';

createBuiltinMCPServerCardTestSuite({
  suiteName: 'NestJS built-in MCP Server Card',
  startServer: async mastra => {
    const moduleRef = await Test.createTestingModule({ imports: [MastraModule.register({ mastra })] }).compile();
    const app = moduleRef.createNestApplication();
    await app.listen(0);
    const { port } = app.getHttpServer().address() as { port: number };
    return { url: `http://localhost:${port}`, close: () => app.close() };
  },
});
