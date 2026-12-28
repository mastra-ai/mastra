import { randomUUID } from 'node:crypto';
import type { Event } from '@mastra/core/events';
import { afterEach, describe, expect, it } from 'vitest';
import { makeLoadingProxy, makeOutageProxy, makeXaddDropProxy, REDIS_URL, waitFor } from '../test-fixtures/harness';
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

// node-redis 6 rejects a command that is still queued when its command timeout
// runs out (5 s by default on an injected client). The command was never
// sent, so publish must retry it like any other connection failure.
describe('publish retries when the client times out a queued command', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it('delivers an event published during an outage longer than the command timeout', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeOutageProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) });
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-timeout-${randomUUID()}`;
    const publisher = new RedisStreamsPubSub({
      url: `redis://127.0.0.1:${await proxy.listening}`,
      keyPrefix,
      redisOptions: { commandOptions: { timeout: 200 } },
    });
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

describe('publishRetryBudgetMs', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  // Node turns a timer delay it cannot represent into 1 ms, so such a budget
  // would cut off publishes that were about to succeed.
  it.each([Number.NaN, Infinity, -1, 2_147_483_648])('rejects a budget of %s', budget => {
    expect(() => new RedisStreamsPubSub({ url: REDIS_URL, publishRetryBudgetMs: budget })).toThrow(
      'publishRetryBudgetMs must be a number of milliseconds from 0 to 2147483647',
    );
  });

  // A budget of 0 used to be spent before the first attempt, so every publish
  // rejected without writing anything.
  it('delivers on a healthy connection with a budget of 0', async () => {
    const keyPrefix = `publish-no-budget-${randomUUID()}`;
    const publisher = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, publishRetryBudgetMs: 0 });
    cleanups.push(() => publisher.close());
    const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
    cleanups.push(() => subscriber.close());
    const received: Event[] = [];
    await subscriber.subscribe('topic', async (event, ack) => {
      received.push(event);
      await ack?.();
    });

    await publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: { n: 1 } });

    await waitFor(async () => received.length > 0, 10_000);
    expect(received.map(event => event.data)).toEqual([{ n: 1 }]);
  }, 30_000);

  it('makes one attempt with a budget of 0 and does not retry a write the connection dropped', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeXaddDropProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) }, 'before');
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-no-budget-${randomUUID()}`;
    const publisher = new RedisStreamsPubSub({
      url: `redis://127.0.0.1:${await proxy.listening}`,
      keyPrefix,
      publishRetryBudgetMs: 0,
    });
    cleanups.push(() => publisher.close());
    const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
    cleanups.push(() => subscriber.close());
    const received: Event[] = [];
    await subscriber.subscribe('topic', async (event, ack) => {
      received.push(event);
      await ack?.();
    });

    await expect(publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} })).rejects.toThrow();

    expect(proxy.dropped).toBe(true);
    // The proxy is reachable again at once, so a retry would have delivered.
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(received).toEqual([]);
  }, 30_000);

  // The wait between attempts is 250 ms. It used to run in full, so a publish
  // with a 100 ms budget rejected after about 260 ms.
  it('rejects at a budget shorter than the retry delay, not after a full delay', async () => {
    const realUrl = new URL(REDIS_URL);
    const proxy = makeXaddDropProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) }, 'before', {
      closeListenerAfterDrop: true,
    });
    cleanups.push(() => proxy.close());
    const publisher = new RedisStreamsPubSub({
      url: `redis://127.0.0.1:${await proxy.listening}`,
      keyPrefix: `publish-budget-${randomUUID()}`,
      publishRetryBudgetMs: 100,
    });
    cleanups.push(() => publisher.close());
    // Connect the writer first, so the measurement holds only the publish.
    await publisher.getLeaseOwner('warmup');

    const startedAt = Date.now();
    await expect(publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} })).rejects.toThrow();
    const elapsed = Date.now() - startedAt;

    expect(proxy.dropped).toBe(true);
    expect(elapsed).toBeLessThan(220);
  }, 15_000);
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

// During a cluster or proxy failover the server answers writes with an error
// reply instead of dropping the connection. Publish must retry those too, or a
// terminal event published in that window is lost (#32977).
describe('publish retries failover error replies', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!().catch(() => {});
  });

  it.each([
    'READONLY You cannot write against a read only replica.',
    'MOVED 3999 127.0.0.1:6381',
    'TRYAGAIN Multiple keys request during rehashing of slot',
    'CLUSTERDOWN The cluster is down',
    'MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to no',
    'ERR server closed connection',
  ])(
    'delivers an event published while the server replies %s',
    async reply => {
      const realUrl = new URL(REDIS_URL);
      const proxy = makeLoadingProxy({ host: realUrl.hostname, port: Number(realUrl.port || 6379) }, reply);
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-failover-${randomUUID()}`;
      const publisher = new RedisStreamsPubSub({ url: `redis://127.0.0.1:${await proxy.listening}`, keyPrefix });
      cleanups.push(() => publisher.close());
      const subscriber = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix, blockMs: 50 });
      cleanups.push(() => subscriber.close());

      const received: Event[] = [];
      await subscriber.subscribe('topic', async (event, ack) => {
        received.push(event);
        await ack?.();
      });
      // Connect the publisher before the failover starts.
      await publisher.publish('topic', { type: 'warmup', runId: 'run-1', data: {} });
      await waitFor(async () => received.length === 1, 10_000);

      const failover = proxy.restart(1_500);
      await publisher.publish('topic', { type: 'finish', runId: 'run-1', data: { n: 1 } });
      await failover;

      expect(proxy.loadingReplies).toBeGreaterThan(0);
      await waitFor(async () => received.length === 2, 10_000);
      expect(received[1]!.type).toBe('finish');
    },
    30_000,
  );
});
