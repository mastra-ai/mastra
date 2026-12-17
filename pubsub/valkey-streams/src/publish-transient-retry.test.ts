import { randomUUID } from 'node:crypto';
import type { Event } from '@mastra/core/events';
import { TimeoutError } from '@valkey/valkey-glide';
import { afterEach, describe, expect, it } from 'vitest';
import {
  makeLoadingProxy,
  makeOutageProxy,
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

// While Valkey is unreachable GLIDE rejects each command with a TimeoutError
// once its `requestTimeout` (250 ms by default) runs out, and reconnects in
// the background. Publish must keep retrying until Valkey is back.
describe('publish retries through an outage longer than the request timeout', () => {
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

describe('publish gives up when Valkey stays down', () => {
  // Which error comes out depends on whether the last attempt's request timeout
  // or the budget runs out first; either way publish stops at the budget.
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
    expect(error instanceof PublishRetryBudgetExhaustedError || error instanceof TimeoutError).toBe(true);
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
  // a PING the loading server refuses, so publish sees request timeouts until
  // the dataset is loaded. A timed-out request can still reach Valkey later,
  // so the event may arrive twice.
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
