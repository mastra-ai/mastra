import { Agent } from '@mastra/core/agent';
import { createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { PostgresStore } from '@mastra/pg';
import { RedisStreamsPubSub } from '../src/index.ts';

const role = process.env.STALE_ROLE;
const storage = new PostgresStore({
  id: `stale-${role}`,
  connectionString: process.env.POSTGRES_CONNECTION_STRING,
  schemaName: process.env.STALE_SCHEMA,
});
const pubsub = new RedisStreamsPubSub({
  url: process.env.REDIS_URL,
  keyPrefix: process.env.STALE_PREFIX,
  blockMs: 100,
  reclaimIntervalMs: 1000,
});
const text = role === 'victim' ? 'STALE output from the superseded worker' : 'Recovered successfully';
const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'stale-publish-test',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream() {
    console.info('model-entered');
    // The test freezes the victim here. Its timer fires once it is resumed, long after the successor finished.
    if (role === 'victim') await new Promise(resolve => setTimeout(resolve, 2_000));
    const chunks = [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'answer' },
      { type: 'text-delta', id: 'answer', delta: text },
      { type: 'text-end', id: 'answer' },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ];
    return {
      stream: new ReadableStream({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk) return controller.enqueue(chunk);
          controller.close();
          // Every chunk was consumed, so the worker has reached the point where it would publish them.
          console.info('model-drained');
        },
      }),
    };
  },
};
const agent = createEventedAgent({
  agent: new Agent({ id: 'stale-agent', name: 'stale-agent', instructions: 'Answer.', model }),
});
const mastra = new Mastra({ storage, pubsub, agents: { [agent.id]: agent } });
await storage.init();
if (role !== 'api') await mastra.startWorkers();
console.info('stale-ready');
if (role === 'api') {
  const result = await agent.stream('Hello');
  console.info(`run-id:${result.runId}`);
  console.info(`caller-completed:${await result.output.text}`);
}
setInterval(() => {}, 1000);
