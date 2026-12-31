import { randomUUID } from 'node:crypto';
import type { Event } from '@mastra/core/events';
import { ConnectionError, TimeoutError } from '@valkey/valkey-glide';
import { afterEach, describe, expect, it } from 'vitest';
import {
  makeLoadingProxy,
  makeOutageProxy,
  makeStallProxy,
  makeXaddDropProxy,
  VALKEY_URL,
  valkeyTarget,
  waitFor,
} from '../test-fixtures/harness';
import { createClient } from './client';
import { PublishRetryBudgetExhaustedError, ValkeyStreamsPubSub } from './index';
import type { ValkeyStreamsPubSubConfig } from './index';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function createPubSub(url: string, keyPrefix: string, extra: ValkeyStreamsPubSubConfig = {}) {
  const ps = new ValkeyStreamsPubSub({ url, keyPrefix, blockMs: 50, ...extra });
  cleanups.push(() => ps.close());
  return ps;
}

/** Subscribe straight to Valkey and collect every delivery. */
async function collect(keyPrefix: string, topic: string): Promise<Event[]> {
  const subscriber = createPubSub(VALKEY_URL, keyPrefix);
  const received: Event[] = [];
  await subscriber.subscribe(topic, async (event, ack) => {
    received.push(event);
    await ack?.();
  });
  cleanups.push(() => subscriber.clearTopic(topic));
  return received;
}

/** Run ids in delivery order, one per event id: a retried write may be delivered twice. */
const distinctRunIds = (received: Event[]) => [...new Map(received.map(event => [event.id, event.runId])).values()];

// `workflows` is in deleteAcknowledgedTopics, so its publish is one EVAL;
// `topic` publishes with MULTI/XADD/PEXPIRE/EXEC.
const TOPICS = ['topic', 'workflows'] as const;

// A dropped connection fails the write in flight on it. GLIDE reconnects but
// does not resend it, so publish must retry or the event is lost.
describe('publish retries when the connection drops mid-write', () => {
  describe.each(TOPICS)('on %s', topic => {
    it('delivers the event when the connection drops before Valkey writes it', async () => {
      const proxy = makeXaddDropProxy(valkeyTarget(), 'before');
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-retry-${randomUUID()}`;
      const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
      const received = await collect(keyPrefix, topic);

      await publisher.publish(topic, { type: 'test.event', runId: 'run-1', data: { n: 1 } });

      expect(proxy.dropped).toBe(true);
      await waitFor(() => received.length > 0);
      await sleep(300);
      expect(received.map(event => event.data)).toEqual([{ n: 1 }]);
    }, 15_000);

    it('delivers the event, twice with one event id, when the reply is lost after the write', async () => {
      const proxy = makeXaddDropProxy(valkeyTarget(), 'after');
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-retry-${randomUUID()}`;
      const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
      const received = await collect(keyPrefix, topic);

      await publisher.publish(topic, { type: 'test.event', runId: 'run-1', data: { n: 1 } });

      expect(proxy.dropped).toBe(true);
      // The write landed before its reply was lost, so the retry appends a second copy.
      await waitFor(() => received.length >= 2);
      expect(new Set(received.map(event => event.id)).size).toBe(1);
      expect(received.map(event => event.data)).toEqual([{ n: 1 }, { n: 1 }]);
    }, 15_000);
  });
});

// While Valkey is unreachable GLIDE reconnects in the background. A write sent
// meanwhile must reach Valkey once it is back, well past the 250 ms that
// GLIDE waits for a reply by default.
describe('publish through an outage longer than the default request timeout', () => {
  it('delivers an event published while Valkey was unreachable', async () => {
    const proxy = makeOutageProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-outage-${randomUUID()}`;
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
    const received = await collect(keyPrefix, 'topic');
    await publisher.publish('topic', { type: 'test.event', runId: 'before-outage', data: {} });

    await proxy.stop();
    const publishing = publisher.publish('topic', { type: 'test.event', runId: 'during-outage', data: {} });
    // Hold the outage open for several request timeouts.
    await sleep(1_000);
    await proxy.start();

    await publishing;
    await waitFor(() => received.some(event => event.runId === 'during-outage'));
    expect(distinctRunIds(received)).toEqual(['before-outage', 'during-outage']);
  }, 15_000);
});

// A busy server answers late but still runs every command it was sent. If
// publish treated a late reply as a failed write and sent the event again, each
// copy would land once the server caught up.
describe('publish while Valkey is too busy to answer', () => {
  it.each(TOPICS)(
    'appends the event to %s once when the stall outlasts the default request timeout',
    async topic => {
      const proxy = makeStallProxy(valkeyTarget());
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-stall-${randomUUID()}`;
      const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
      const raw = createClient({ url: VALKEY_URL });
      await raw.connect();
      cleanups.push(async () => {
        await raw.del(`${keyPrefix}:${topic}`);
        await raw.quit();
      });
      await publisher.publish(topic, { type: 'test.event', runId: 'before-stall', data: {} });

      // Several times GLIDE's default 250 ms request timeout.
      const stall = proxy.stall(1_400);
      await publisher.publish(topic, { type: 'test.event', runId: 'during-stall', data: {} });
      await stall;
      await sleep(500);

      const entries = await raw.xRange(`${keyPrefix}:${topic}`, '-', '+');
      const runIds = entries.map(entry => (JSON.parse(entry.message.event!) as Event).runId);
      expect(runIds).toEqual(['before-stall', 'during-stall']);
    },
    15_000,
  );

  // A caller who sets a short request timeout gets the timeout as the result:
  // the write may still land, so it must not be sent a second time.
  it('rejects with the timeout and does not resend when the caller set a short request timeout', async () => {
    const proxy = makeStallProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-stall-${randomUUID()}`;
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix, {
      valkeyOptions: { requestTimeout: 250 },
    });
    const raw = createClient({ url: VALKEY_URL });
    await raw.connect();
    cleanups.push(async () => {
      await raw.del(`${keyPrefix}:topic`);
      await raw.quit();
    });
    await publisher.publish('topic', { type: 'test.event', runId: 'before-stall', data: {} });

    const stall = proxy.stall(1_400);
    await expect(
      publisher.publish('topic', { type: 'test.event', runId: 'during-stall', data: {} }),
    ).rejects.toBeInstanceOf(TimeoutError);
    await stall;
    await sleep(500);

    const entries = await raw.xRange(`${keyPrefix}:topic`, '-', '+');
    const runIds = entries.map(entry => (JSON.parse(entry.message.event!) as Event).runId);
    expect(runIds).toEqual(['before-stall', 'during-stall']);
  }, 15_000);
});

describe('publish gives up when Valkey stays down', () => {
  // The attempt that is waiting for Valkey when the budget ends is cut short
  // by the budget; if none is waiting, the last connection error comes out.
  it('rejects once the retry budget runs out', async () => {
    const proxy = makeXaddDropProxy(valkeyTarget(), 'before', { closeListenerAfterDrop: true });
    cleanups.push(() => proxy.close());
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, `publish-budget-${randomUUID()}`, {
      publishRetryBudgetMs: 2_000,
    });

    const startedAt = Date.now();
    const error = await publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} }).then(
      () => undefined,
      (err: unknown) => err,
    );
    const elapsed = Date.now() - startedAt;

    expect(proxy.dropped).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(1_990);
    expect(elapsed).toBeLessThan(3_000);
    expect(error instanceof PublishRetryBudgetExhaustedError || error instanceof ConnectionError).toBe(true);
  }, 15_000);

  // The attempt in flight never settles within the budget, so the budget
  // itself has to cut it short.
  it('rejects with PublishRetryBudgetExhaustedError when the request timeout is longer than the budget', async () => {
    const proxy = makeXaddDropProxy(valkeyTarget(), 'before', { closeListenerAfterDrop: true });
    cleanups.push(() => proxy.close());
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, `publish-budget-${randomUUID()}`, {
      publishRetryBudgetMs: 2_000,
      valkeyOptions: { requestTimeout: 10_000 },
    });

    const startedAt = Date.now();
    const error = await publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} }).then(
      () => undefined,
      (err: unknown) => err,
    );
    const elapsed = Date.now() - startedAt;

    expect(proxy.dropped).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(1_990);
    expect(elapsed).toBeLessThan(3_000);
    expect(error).toBeInstanceOf(PublishRetryBudgetExhaustedError);
  }, 15_000);
});

describe('publish with a retry budget of 0', () => {
  // A budget of 0 used to be spent before the first attempt, so every publish
  // rejected without writing anything.
  it('delivers on a healthy connection', async () => {
    const keyPrefix = `publish-no-budget-${randomUUID()}`;
    const publisher = createPubSub(VALKEY_URL, keyPrefix, { publishRetryBudgetMs: 0 });
    const received = await collect(keyPrefix, 'topic');

    await publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: { n: 1 } });

    await waitFor(() => received.length > 0);
    expect(received.map(event => event.data)).toEqual([{ n: 1 }]);
  }, 15_000);

  it('makes one attempt and does not retry a write the connection dropped', async () => {
    const proxy = makeXaddDropProxy(valkeyTarget(), 'before');
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-no-budget-${randomUUID()}`;
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix, {
      publishRetryBudgetMs: 0,
    });
    const received = await collect(keyPrefix, 'topic');

    await expect(publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} })).rejects.toThrow();

    expect(proxy.dropped).toBe(true);
    // The proxy is reachable again at once, so a retry would have delivered.
    await sleep(700);
    expect(received).toEqual([]);
  }, 15_000);
});

describe('publish with a retry budget shorter than the retry delay', () => {
  // The wait between attempts is 250 ms. It used to run in full, so a publish
  // with a 100 ms budget rejected after about 260 ms.
  it('rejects at the budget, not after a full retry delay', async () => {
    const proxy = makeXaddDropProxy(valkeyTarget(), 'before', { closeListenerAfterDrop: true });
    cleanups.push(() => proxy.close());
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, `publish-budget-${randomUUID()}`, {
      publishRetryBudgetMs: 100,
    });
    // Connect the writer first, so the measurement holds only the publish.
    await publisher.getLeaseOwner('warmup');

    const startedAt = Date.now();
    await expect(publisher.publish('topic', { type: 'test.event', runId: 'run-1', data: {} })).rejects.toThrow();
    const elapsed = Date.now() - startedAt;

    expect(proxy.dropped).toBe(true);
    expect(elapsed).toBeLessThan(220);
  }, 15_000);
});

describe('publish retries while Valkey is loading its dataset', () => {
  // GLIDE reports the LOADING reply to the XADD queued in MULTI as the batch's
  // error, so both publish paths see `BusyLoadingError`. LOADING reaches an
  // open connection when, for example, a replica starts a full resync.
  it.each(TOPICS)(
    'delivers an event to %s that Valkey answered LOADING, once loading ends',
    async topic => {
      const proxy = makeLoadingProxy(valkeyTarget());
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-loading-${randomUUID()}`;
      const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
      const received = await collect(keyPrefix, topic);
      await publisher.publish(topic, { type: 'test.event', runId: 'before-loading', data: {} });

      const loading = proxy.load(1_500);
      const startedAt = Date.now();
      await publisher.publish(topic, { type: 'test.event', runId: 'while-loading', data: {} });
      const elapsed = Date.now() - startedAt;
      await loading;

      expect(proxy.refused).toContain(topic === 'workflows' ? 'EVAL' : 'XADD');
      expect(elapsed).toBeGreaterThan(1_000);
      await waitFor(() => received.some(event => event.runId === 'while-loading'));
      await sleep(300);
      // A refused write is never applied, so nothing is delivered twice.
      expect(received.map(event => event.runId)).toEqual(['before-loading', 'while-loading']);
    },
    15_000,
  );

  // A restart drops the connection, and GLIDE's reconnect handshake ends with
  // a PING the loading server refuses, so the connection only comes back once
  // the dataset is loaded. A write cut off by the drop may have landed, so the
  // event may arrive twice.
  it('delivers an event published while a restarted Valkey loads its dataset', async () => {
    const proxy = makeLoadingProxy(valkeyTarget());
    cleanups.push(() => proxy.close());
    const keyPrefix = `publish-restart-${randomUUID()}`;
    const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
    const received = await collect(keyPrefix, 'topic');
    await publisher.publish('topic', { type: 'test.event', runId: 'before-restart', data: {} });

    const loading = proxy.restart(1_500);
    await publisher.publish('topic', { type: 'test.event', runId: 'while-loading', data: {} });
    await loading;

    expect(proxy.refused).toContain('PING');
    await waitFor(() => received.some(event => event.runId === 'while-loading'));
    expect(distinctRunIds(received)).toEqual(['before-restart', 'while-loading']);
  }, 15_000);
});

// During a cluster or proxy failover the server answers writes with an error
// reply instead of dropping the connection. Publish must retry those too, or a
// terminal event published in that window is lost (#32977).
describe.each(TOPICS)('publish to %s retries failover error replies', topic => {
  it.each([
    'READONLY You cannot write against a read only replica.',
    'MOVED 3999 127.0.0.1:6381',
    'ASK 3999 127.0.0.1:6381',
    'TRYAGAIN Multiple keys request during rehashing of slot',
    'CLUSTERDOWN The cluster is down',
    'MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to no',
    'ERR server closed connection',
  ])(
    'delivers an event published while the server replies %s',
    async reply => {
      const proxy = makeLoadingProxy(valkeyTarget(), reply);
      cleanups.push(() => proxy.close());
      const keyPrefix = `publish-failover-${randomUUID()}`;
      const publisher = createPubSub(`valkey://127.0.0.1:${await proxy.listening}`, keyPrefix);
      const received = await collect(keyPrefix, topic);
      // Connect the publisher before the failover starts.
      await publisher.publish(topic, { type: 'warmup', runId: 'run-1', data: {} });

      const failover = proxy.load(700);
      await publisher.publish(topic, { type: 'finish', runId: 'run-1', data: { n: 1 } });
      await failover;

      expect(proxy.refused).toContain(topic === 'workflows' ? 'EVAL' : 'XADD');
      await waitFor(() => received.length >= 2);
      expect(received.map(event => event.type)).toEqual(['warmup', 'finish']);
    },
    15_000,
  );
});

describe('publish does not retry an error a later attempt cannot get past', () => {
  it.each(TOPICS)(
    'rejects at once when the %s stream key holds a string (WRONGTYPE)',
    async topic => {
      const keyPrefix = `publish-wrongtype-${randomUUID()}`;
      const raw = createClient({ url: VALKEY_URL });
      await raw.connect();
      cleanups.push(async () => {
        await raw.del(`${keyPrefix}:${topic}`);
        await raw.quit();
      });
      await raw.set(`${keyPrefix}:${topic}`, 'not a stream');
      const publisher = createPubSub(VALKEY_URL, keyPrefix, { publishRetryBudgetMs: 5_000 });

      const startedAt = Date.now();
      await expect(publisher.publish(topic, { type: 'test.event', runId: 'run-1', data: {} })).rejects.toThrow(
        /WRONGTYPE/,
      );
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    },
    15_000,
  );
});
