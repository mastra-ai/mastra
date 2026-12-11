import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { RedisStreamsPubSub } from '../src/index.ts';
import { crashLoop } from './crash-loop-workflow.ts';

const mastra = new Mastra({
  logger: false,
  workflows: { crashLoop },
  storage: new LibSQLStore({ id: 'crash-loop-workflow', url: process.env.STORAGE_URL! }),
  pubsub: new RedisStreamsPubSub({
    url: process.env.REDIS_URL,
    keyPrefix: process.env.KEY_PREFIX,
    blockMs: 100,
    reclaimIdleMs: 1_000,
    reclaimIntervalMs: 250,
  }),
});
await mastra.startWorkers();

if (process.env.START) {
  const run = await mastra.getWorkflow('crashLoop').createRun({ runId: process.env.RUN_ID });
  await run.startAsync({ inputData: {} });
}
console.info('server-ready');
