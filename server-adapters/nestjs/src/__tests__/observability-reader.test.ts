import { createObservabilityReaderTestSuite } from '@mastra/server-adapters-test-suite';
import { Test } from '@nestjs/testing';
import { MastraModule } from '../index';

createObservabilityReaderTestSuite({
  startServer: async mastra => {
    const moduleRef = await Test.createTestingModule({
      imports: [MastraModule.register({ mastra })],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    return { url: (await app.getUrl()).replace('[::1]', '127.0.0.1'), close: () => app.close() };
  },
});
