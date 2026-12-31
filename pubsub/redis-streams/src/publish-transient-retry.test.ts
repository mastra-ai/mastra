import { randomUUID } from 'node:crypto';
import { StreamsProxy } from '@internal/pubsub-test-utils';
import { expect, it } from 'vitest';
import { REDIS_URL, waitFor } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

// node-redis 6 rejects a command that is still queued when its command timeout
// runs out (5 s by default on an injected client). The command was never
// sent, so publish must retry it like any other connection failure.
it('delivers an event published during an outage longer than the command timeout', async () => {
  const proxy = await StreamsProxy.start(REDIS_URL);
  const keyPrefix = `publish-timeout-${randomUUID()}`;
  const publisher = new RedisStreamsPubSub({
    url: proxy.url,
    keyPrefix,
    redisOptions: { commandOptions: { timeout: 200 } },
  });
  const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
  try {
    const received: string[] = [];
    await subscriber.subscribe('topic', async (event, ack) => {
      received.push(event.runId!);
      await ack?.();
    });
    await publisher.publish('topic', { type: 'test.event', runId: 'before-outage', data: {} });

    await proxy.stop();
    const publishing = publisher.publish('topic', { type: 'test.event', runId: 'during-outage', data: {} });
    // Hold the outage open for several command timeouts.
    await new Promise(resolve => setTimeout(resolve, 1_000));
    await proxy.start();

    await publishing;
    await waitFor(async () => received.includes('during-outage'), 10_000);
    expect(received).toEqual(['before-outage', 'during-outage']);
  } finally {
    await subscriber.close();
    await publisher.close();
    await proxy.close();
  }
});
