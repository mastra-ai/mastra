import { randomUUID } from 'node:crypto';
import type { Event } from '@mastra/core/events';
import { createClient } from 'redis';
import { afterEach, describe, expect, it } from 'vitest';
import { makeOutageProxy, makeXaddDropProxy, REDIS_URL, waitFor } from '../test-fixtures/harness';
import { PublishRetryBudgetExhaustedError, RedisStreamsPubSub } from './index';

// A dropped connection fails the XADD in flight on it. node-redis reconnects
// but does not resend it, so publish must retry or the event is lost.
describe('publish retries when the connection drops mid-XADD', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it.each(['before', 'after'] as const)(
    'delivers the event when the connection drops %s Redis writes it',
    async mode => {
      const realUrl = new URL(REDIS_URL);
      const proxy = makeXaddDropProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) }, mode);
      cleanups.push(() => proxy.close());
      const port = await proxy.listening;
      const keyPrefix = `publish-retry-${randomUUID()}`;

      const publisher = new RedisStreamsPubSub({ url: `redis://127.0.0.1:${port}`, keyPrefix, blockMs: 50 });
      cleanups.push(() => publisher.close());
      const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
      cleanups.push(() => subscriber.close());

      const received: Event[] = [];
      await subscriber.subscribe('topic', async (event, ack) => {
        received.push(event);
        await ack?.();
      });

      await publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: { n: 1 } });

      expect(proxy.dropped).toBe(true);
      await waitFor(async () => received.length > 0, 10_000);
      if (mode === 'after') {
        await waitFor(async () => received.length >= 2, 10_000);
      }
      // A lost reply means the retry appends a second copy of the same event id.
      const ids = new Set(received.map(event => event.id));
      expect(ids.size).toBe(1);
      expect(received[0]!.data).toEqual({ n: 1 });
      if (mode === 'before') {
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(received).toHaveLength(1);
      }
    },
    30_000,
  );
});

// An injected client keeps node-redis 6's default command timeout, which
// rejects a command that is still queued when it runs out. The command was
// never sent, so publish must retry it like any other connection failure.
describe('publish retries when the client times out a queued command', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it('delivers an event published during an outage longer than the command timeout', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeOutageProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) });
    cleanups.push(() => proxy.close());
    const client = createClient({
      url: `redis://127.0.0.1:${await proxy.listening}`,
      commandOptions: { timeout: 200 },
    });
    client.on('error', () => {});
    const keyPrefix = `publish-timeout-${randomUUID()}`;
    const publisher = new RedisStreamsPubSub({ client, keyPrefix });
    cleanups.push(() => publisher.close());
    const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
    cleanups.push(() => subscriber.close());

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
  }, 30_000);
});

// node-redis parks commands issued while it reconnects in its offline queue,
// where they never settle. Publish must still give up once its budget is spent.
describe('publish gives up when Redis stays down after the drop', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it('rejects with PublishRetryBudgetExhaustedError once the retry budget runs out', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeXaddDropProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) }, 'before', {
      closeListenerAfterDrop: true,
    });
    cleanups.push(() => proxy.close());
    const port = await proxy.listening;
    const publisher = new RedisStreamsPubSub({
      url: `redis://127.0.0.1:${port}`,
      keyPrefix: `publish-budget-${randomUUID()}`,
      publishRetryBudgetMs: 2_000,
    });
    cleanups.push(() => publisher.close());

    const startedAt = Date.now();
    const publishing = publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: { n: 1 } });
    await expect(publishing).rejects.toBeInstanceOf(PublishRetryBudgetExhaustedError);
    expect(proxy.dropped).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 15_000);
});
