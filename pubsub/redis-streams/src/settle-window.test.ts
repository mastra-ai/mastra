import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { expect, it } from 'vitest';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The in-flight guard must be cleared only after the entry is settled. Slowing
// the settle script inside the client (it alone uses pcall) keeps the entry
// pending over several reclaim passes after ack() was called.
it('does not redeliver an entry while its ack is still being settled', async () => {
  const client = createClient({ url: REDIS_URL }) as RedisClientType;
  const evalScript = client.eval.bind(client);
  Object.assign(client, {
    eval: async (...args: Parameters<typeof evalScript>) => {
      if (String(args[0]).includes('redis.pcall("XPENDING"')) await sleep(500);
      return evalScript(...args);
    },
  });
  const pubsub = new RedisStreamsPubSub({
    client,
    keyPrefix: `settle-window-${randomUUID()}`,
    blockMs: 50,
    reclaimIdleMs: 200,
    reclaimIntervalMs: 100,
  });
  try {
    let deliveries = 0;
    await pubsub.subscribe(
      'topic',
      async (_event, ack) => {
        deliveries++;
        void ack?.();
      },
      { group: 'workers' },
    );
    await pubsub.publish('topic', { type: 'test', data: {}, runId: 'run-1' });
    await sleep(1_500);
    expect(deliveries).toBe(1);
  } finally {
    await pubsub.close();
  }
});
