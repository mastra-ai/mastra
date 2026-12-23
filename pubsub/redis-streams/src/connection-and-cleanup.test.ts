import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { Event, EventCallback } from '@mastra/core/events';
import { createClient } from 'redis';
import type { RedisClientType } from 'redis';
import { afterEach, describe, expect, it } from 'vitest';
import { getFreePort, REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

function makeEvent(overrides: Partial<Omit<Event, 'id' | 'createdAt'>> = {}): Omit<Event, 'id' | 'createdAt'> {
  return {
    type: 'test',
    data: {},
    runId: 'run-1',
    ...overrides,
  };
}

/**
 * TCP proxy in front of Redis whose live connections we can sever on demand,
 * simulating a server-side drop (Redis restart / OOM-kill / idle reset) that
 * the client did not initiate.
 */
function makeSeverableProxy(targetUrl: string) {
  const parsed = new URL(targetUrl);
  const hostname = parsed.hostname;
  // A portless redis:// URL yields port === '' → Number('') === 0; fall back to
  // the Redis default so the proxy dials the real server, not port 0.
  const upstreamPort = Number(parsed.port) || 6379;
  const sockets = new Set<net.Socket>();
  const server = net.createServer(client => {
    const upstream = net.connect(upstreamPort, hostname);
    sockets.add(client);
    sockets.add(upstream);
    client.on('close', () => sockets.delete(client));
    upstream.on('close', () => sockets.delete(upstream));
    client.on('error', () => {});
    upstream.on('error', () => {});
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const listening = new Promise<number>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
  return {
    listening,
    sever() {
      for (const s of sockets) s.destroy();
      sockets.clear();
    },
    /**
     * Sever every connection and stop listening, so reconnects get
     * ECONNREFUSED and clients sit in backoff as they would in an outage.
     */
    async refuse() {
      await listening;
      // close() stops accepting at once but calls back only after open sockets end.
      const closed = new Promise<void>(r => server.close(() => r()));
      this.sever();
      await closed;
    },
    async accept() {
      const port = await listening;
      await new Promise<void>(r => server.listen(port, '127.0.0.1', () => r()));
    },
    close() {
      this.sever();
      return new Promise<void>(r => server.close(() => r()));
    },
  };
}

describe('RedisStreamsPubSub connection resilience and topic cleanup', () => {
  let pubsubs: RedisStreamsPubSub[] = [];
  let inspectors: RedisClientType[] = [];

  function createPubSub(config: ConstructorParameters<typeof RedisStreamsPubSub>[0] = {}): RedisStreamsPubSub {
    const ps = new RedisStreamsPubSub({ url: REDIS_URL, blockMs: 200, ...config });
    pubsubs.push(ps);
    return ps;
  }

  async function createInspector(): Promise<RedisClientType> {
    const client = createClient({ url: REDIS_URL }) as RedisClientType;
    client.on('error', () => {});
    await client.connect();
    inspectors.push(client);
    return client;
  }

  afterEach(async () => {
    await Promise.allSettled(pubsubs.map(ps => ps.close()));
    pubsubs = [];
    await Promise.allSettled(inspectors.map(c => c.destroy()));
    inspectors = [];
  });

  describe('shutdown batch drainage', () => {
    it.each([true, false])('delivers the acquired batch and preserves ACK ownership (ack=%s)', async shouldAck => {
      const prefix = `shutdown-${randomUUID()}`;
      const ps = createPubSub({ keyPrefix: prefix, reclaimIntervalMs: 0 });
      const inspector = await createInspector();
      for (let i = 0; i < 10; i++) {
        await ps.publish('topic', makeEvent({ runId: String(i) }));
      }
      const delivered: string[] = [];
      const acks: Promise<void>[] = [];
      let stop: Promise<void> | undefined;
      const cb: EventCallback = (event, ack) => {
        delivered.push(event.runId);
        if (shouldAck) acks.push(ack());
        if (delivered.length === 1) stop = ps.unsubscribe('topic', cb);
      };
      try {
        await ps.subscribe('topic', cb, { group: 'workers' });
        await expect.poll(() => stop !== undefined).toBe(true);
        await stop;
        expect(delivered).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
        await Promise.all(acks);
        const pending = await inspector.xPending(`${prefix}:topic`, 'workers');
        expect(pending.pending).toBe(shouldAck ? 0 : 10);
      } finally {
        await ps.close();
        await inspector.del(`${prefix}:topic`);
      }
    });
  });

  describe('connection drops', () => {
    it('survives a server-side socket close: no unhandled error, publish recovers', async () => {
      const proxy = makeSeverableProxy(REDIS_URL);
      const unhandled: unknown[] = [];
      const onUncaught = (err: unknown) => unhandled.push(err);
      process.on('uncaughtException', onUncaught);

      // Not registered with createPubSub(): this instance must close while the
      // proxy is still up (a client stranded behind a dead proxy retries its
      // reconnect forever, so a later close() would hang the afterEach hook).
      let ps: RedisStreamsPubSub | undefined;
      try {
        const port = await proxy.listening;
        ps = new RedisStreamsPubSub({ url: `redis://127.0.0.1:${port}`, blockMs: 200 });
        const topic = `sever-${randomUUID()}`;
        const received: Event[] = [];
        const cb: EventCallback = (event, ack) => {
          received.push(event);
          void ack?.();
        };
        await ps.subscribe(topic, cb);

        await ps.publish(topic, makeEvent({ data: { n: 1 } }));
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(1);

        // Drop every live connection out from under the client, as a Redis
        // restart would. node-redis reconnects on its own — but only if an
        // 'error' listener exists; without one this test hangs on the next
        // publish and records an uncaughtException.
        proxy.sever();
        await new Promise(r => setTimeout(r, 300));

        const outcome = await Promise.race([
          ps.publish(topic, makeEvent({ data: { n: 2 } })).then(() => 'resolved' as const),
          new Promise<'hung'>(r => setTimeout(() => r('hung'), 8000)),
        ]);
        expect(outcome).toBe('resolved');
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(2);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('uncaughtException', onUncaught);
        // Order matters: close the pubsub while the proxy still forwards, THEN
        // tear the proxy down (see the note on `ps` above).
        if (ps) await ps.close().catch(() => {});
        await proxy.close();
      }
    }, 30_000);

    // node-redis 5 quit() never settles on a client that is open but in
    // reconnect backoff: it turns the reconnect loop off before QUIT can be
    // written. close() used to quit every client unconditionally and hung
    // forever, even after Redis came back.
    function settlesWithin(promise: Promise<unknown>, ms: number) {
      return Promise.race([
        promise.then(() => 'settled' as const),
        new Promise<'hung'>(r => setTimeout(() => r('hung'), ms)),
      ]);
    }

    it('close() settles when a subscription reader is reconnecting', async () => {
      const proxy = makeSeverableProxy(REDIS_URL);
      try {
        const port = await proxy.listening;
        const prefix = `backoff-${randomUUID()}`;
        const ps = new RedisStreamsPubSub({ url: `redis://127.0.0.1:${port}`, keyPrefix: prefix, blockMs: 200 });
        const inspector = await createInspector();
        await ps.subscribe('topic', (_event, ack) => void ack?.());
        expect(await inspector.xInfoGroups(`${prefix}:topic`)).toHaveLength(1);

        await proxy.refuse();
        await new Promise(r => setTimeout(r, 500));
        const close = ps.close();
        await new Promise(r => setTimeout(r, 200));
        // The fan-out group teardown needs Redis; let it back so only the
        // quit-during-backoff behavior decides whether close() settles.
        await proxy.accept();

        expect(await settlesWithin(close, 10_000)).toBe('settled');
        // Destroying the reconnecting reader must not skip the writer's
        // queued fan-out group teardown.
        expect(await inspector.xInfoGroups(`${prefix}:topic`)).toHaveLength(0);
        await inspector.del(`${prefix}:topic`);
      } finally {
        await proxy.close();
      }
    }, 30_000);

    it('close() settles while the writer is reconnecting and nothing is pending', async () => {
      const proxy = makeSeverableProxy(REDIS_URL);
      try {
        const port = await proxy.listening;
        const prefix = `backoff-${randomUUID()}`;
        const ps = new RedisStreamsPubSub({ url: `redis://127.0.0.1:${port}`, keyPrefix: prefix });
        await ps.publish('topic', makeEvent());

        await proxy.refuse();
        await new Promise(r => setTimeout(r, 500));

        expect(await settlesWithin(ps.close(), 5_000)).toBe('settled');
        const inspector = await createInspector();
        await inspector.del(`${prefix}:topic`);
      } finally {
        await proxy.close();
      }
    }, 30_000);
  });

  describe('trimTopic', () => {
    it("deletes only the given run's entries", async () => {
      const ps = createPubSub();
      const topic = `trim-${randomUUID()}`;
      await ps.publish(topic, makeEvent({ runId: 'a', data: { n: 1 } }));
      await ps.publish(topic, makeEvent({ runId: 'b', data: { n: 2 } }));
      await ps.publish(topic, makeEvent({ runId: 'a', data: { n: 3 } }));

      const inspector = await createInspector();
      const streamKey = `mastra:topic:${topic}`;
      expect(await inspector.xLen(streamKey)).toBe(3);

      await ps.trimTopic(topic, { runId: 'a' });
      expect(await inspector.xLen(streamKey)).toBe(1);

      const received: number[] = [];
      await ps.subscribe(topic, (event, ack) => {
        received.push((event.data as { n: number }).n);
        void ack?.();
      });
      await expect.poll(() => received, { timeout: 5000 }).toEqual([2]);
    }, 15_000);

    it('retains final outcomes but removes saved output and answered suspensions when requested (COR-1500)', async () => {
      const ps = createPubSub();
      const topic = `trim-outcomes-${randomUUID()}`;
      for (const data of [
        { type: 'stream-part' },
        { type: 'run-registered' },
        { type: 'run-completed', status: 'suspended' },
        { type: 'run-completed', status: 'success' },
        { type: 'run-failed', error: 'failed' },
        { type: 'run-aborted' },
      ])
        await ps.publish(topic, makeEvent({ runId: 'a', data }));
      await ps.publish(topic, makeEvent({ runId: 'b', data: { type: 'stream-part' } }));
      await ps.trimTopic(topic, { runId: 'a', retainTerminalEvents: true });
      await ps.trimTopic(topic, { runId: 'a', retainTerminalEvents: true });
      const inspector = await createInspector();
      const entries = await inspector.xRange(`mastra:topic:${topic}`, '-', '+');
      expect(entries.map(entry => JSON.parse(entry.message.event).data.type)).toEqual([
        'run-registered',
        'run-completed',
        'run-failed',
        'run-aborted',
        'stream-part',
      ]);
      await ps.trimTopic(topic, { runId: 'a' });
      expect(await inspector.xLen(`mastra:topic:${topic}`)).toBe(1);
    }, 15_000);

    it('pages through streams longer than one XRANGE page', async () => {
      const ps = createPubSub();
      const topic = `trim-paged-${randomUUID()}`;
      for (let i = 0; i < 1_200; i++) {
        await ps.publish(topic, makeEvent({ runId: i % 2 === 0 ? 'a' : 'b' }));
      }
      await ps.trimTopic(topic, { runId: 'a' });
      const inspector = await createInspector();
      expect(await inspector.xLen(`mastra:topic:${topic}`)).toBe(600);
    }, 30_000);

    it('is a no-op for a topic that was never published to', async () => {
      const ps = createPubSub();
      await expect(ps.trimTopic(`never-${randomUUID()}`, { runId: 'a' })).resolves.toBeUndefined();
    }, 15_000);
  });

  describe('clearTopic', () => {
    it('deletes the topic stream so finished runs release their memory', async () => {
      const ps = createPubSub();
      const topic = `clear-${randomUUID()}`;
      await ps.publish(topic, makeEvent());
      await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      const streamKey = `mastra:topic:${topic}`;
      expect(await inspector.exists(streamKey)).toBe(1);

      await ps.clearTopic(topic);
      expect(await inspector.exists(streamKey)).toBe(0);
    }, 15_000);

    it('is a no-op for a topic that was never published to', async () => {
      const ps = createPubSub();
      await expect(ps.clearTopic(`never-${randomUUID()}`)).resolves.toBeUndefined();
    }, 15_000);

    it('lets a still-attached subscriber recover after the stream is deleted', async () => {
      const ps = createPubSub();
      const topic = `clear-live-${randomUUID()}`;
      const received: string[] = [];
      await ps.subscribe(topic, (event, ack) => {
        received.push((event.data as { n: number }).n.toString());
        void ack?.();
      });

      await ps.publish(topic, makeEvent({ data: { n: 1 } }));
      await expect.poll(() => received, { timeout: 5000 }).toContain('1');

      // Delete the stream (and its consumer group) out from under the live
      // reader, then publish again. Without NOGROUP recovery in the read loop
      // the subscriber would be permanently deaf; with it, delivery resumes.
      await ps.clearTopic(topic);
      await ps.publish(topic, makeEvent({ data: { n: 2 } }));
      await expect.poll(() => received, { timeout: 5000 }).toContain('2');
    }, 20_000);

    it('preserves a latest subscriber position when recovering after deletion', async () => {
      const ps = createPubSub();
      const topic = `clear-latest-${randomUUID()}`;
      const received: number[] = [];
      await ps.publish(topic, makeEvent({ data: { n: 0 } }));
      await ps.subscribe(
        topic,
        (event, ack) => {
          received.push((event.data as { n: number }).n);
          void ack?.();
        },
        { startFrom: 'latest' },
      );

      await ps.publish(topic, makeEvent({ data: { n: 1 } }));
      await expect.poll(() => received, { timeout: 5000 }).toEqual([1]);

      await ps.clearTopic(topic);
      await ps.publish(topic, makeEvent({ data: { n: 2 } }));
      await expect.poll(() => received, { timeout: 5000 }).toEqual([1, 2]);
    }, 20_000);
  });

  describe('per-topic idle retention', () => {
    const ONE_HOUR = 60 * 60 * 1000;
    const ONE_DAY = 24 * 60 * 60 * 1000;
    const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;

    it('bounds a run’s topics by the run-log retention, not the idle backstop', async () => {
      // A finished run whose process died before its delayed clearTopic used
      // to sit in Redis for the full backstop. Its topics are fan-out and
      // their replay history is bounded in the server cache, so they take the
      // retention their cached log does: a day for run topics, matching the
      // lifetime of the record that authorizes reading them (a run parked on
      // a tool approval appends nothing, so this must cover the record's full
      // window), and an hour for thread streams.
      const ps = createPubSub();
      const runId = randomUUID();
      const runTopics = [`agent.stream.${runId}`, `agent.control.${runId}`, `agent.control.${runId}.ack`];
      const threadStream = `agent.thread-stream.${randomUUID()}`;
      const workQueue = `work-queue-${randomUUID()}`;
      for (const topic of [...runTopics, threadStream, workQueue]) await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      for (const topic of runTopics) {
        const pttl = await inspector.pTTL(`mastra:topic:${topic}`);
        expect(pttl).toBeGreaterThan(ONE_HOUR);
        expect(pttl).toBeLessThanOrEqual(ONE_DAY);
      }
      const threadPttl = await inspector.pTTL(`mastra:topic:${threadStream}`);
      expect(threadPttl).toBeGreaterThan(0);
      expect(threadPttl).toBeLessThanOrEqual(ONE_HOUR);
      // A work queue keeps the backstop: its grouped consumers must still find
      // their backlog after an outage.
      expect(await inspector.pTTL(`mastra:topic:${workQueue}`)).toBeGreaterThan(ONE_DAY);
    }, 15_000);

    it('keeps a finished run’s topic bounded when a reader resubscribes to catch the tail', async () => {
      // Subscription setup stamps the TTL because MKSTREAM may have just
      // created the key. It must not promote a run topic to the backstop.
      const ps = createPubSub();
      const topic = `agent.stream.${randomUUID()}`;
      await ps.publish(topic, makeEvent());
      await ps.subscribe(topic, (_event, ack) => void ack?.());

      const inspector = await createInspector();
      const pttl = await inspector.pTTL(`mastra:topic:${topic}`);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(ONE_DAY);
    }, 15_000);

    it('lets a shorter configured backstop cap run topics too', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 60_000 });
      const topic = `agent.stream.${randomUUID()}`;
      await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      const pttl = await inspector.pTTL(`mastra:topic:${topic}`);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    }, 15_000);

    it('leaves run topics unexpiring when expiry is disabled', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 0 });
      const topic = `agent.stream.${randomUUID()}`;
      await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      // -1: the key exists with no TTL, as documented for streamIdleTtlMs: 0.
      expect(await inspector.pTTL(`mastra:topic:${topic}`)).toBe(-1);
    }, 15_000);

    it('still gives non-run topics the seven-day default', async () => {
      const ps = createPubSub();
      const topic = `plain-${randomUUID()}`;
      await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      expect(await inspector.pTTL(`mastra:topic:${topic}`)).toBeGreaterThan(SEVEN_DAYS - 60_000);
    }, 15_000);
  });

  describe('streamIdleTtlMs', () => {
    it('stamps a rolling TTL on the stream key when configured (atomically with the write)', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 60_000 });
      const topic = `ttl-${randomUUID()}`;
      await ps.publish(topic, makeEvent());

      const inspector = await createInspector();
      // No polling: XADD and PEXPIRE run in one MULTI, so the TTL must already
      // be set the moment publish() resolves. A detached PEXPIRE could fail or
      // be skipped (process exit) after the XADD — and on the topic's *last*
      // write there is no next write to self-heal, leaving an immortal stream
      // despite the TTL.
      const pttl = await inspector.pTTL(`mastra:topic:${topic}`);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    }, 15_000);

    it('expires idle streams by default (7 days) on both publish- and subscribe-created keys', async () => {
      // A deployment constructed with defaults must not accumulate immortal
      // streams: under a volatile-* policy they can't be evicted, and under
      // noeviction they grow until Redis rejects writes.
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      const ps = createPubSub();
      const publishTopic = `default-ttl-pub-${randomUUID()}`;
      const subscribeTopic = `default-ttl-sub-${randomUUID()}`;
      await ps.publish(publishTopic, makeEvent());
      await ps.subscribe(subscribeTopic, (_event, ack) => void ack?.());

      const inspector = await createInspector();
      for (const topic of [publishTopic, subscribeTopic]) {
        const pttl = await inspector.pTTL(`mastra:topic:${topic}`);
        expect(pttl).toBeGreaterThan(sevenDays - 60_000);
        expect(pttl).toBeLessThanOrEqual(sevenDays);
      }
    }, 15_000);

    it('keeps delivering to a live subscriber after its idle stream expires', async () => {
      // Expiry, unlike clearTopic(), happens while the reader is blocked in
      // XREADGROUP with no local cursor reset; the read loop must recreate the
      // group and keep delivering.
      const ps = createPubSub({ streamIdleTtlMs: 300 });
      const topic = `ttl-expire-live-${randomUUID()}`;
      const received: number[] = [];
      await ps.subscribe(topic, (event, ack) => {
        received.push((event.data as { n: number }).n);
        void ack?.();
      });
      await ps.publish(topic, makeEvent({ data: { n: 1 } }));
      await expect.poll(() => received, { timeout: 5000 }).toEqual([1]);

      const inspector = await createInspector();
      // The read loop recreates the stream right after it expires, so check that
      // entry 1 is gone (XLEN 0) rather than racing to see the key missing.
      await expect.poll(() => inspector.xLen(`mastra:topic:${topic}`), { timeout: 5000 }).toBe(0);

      await ps.publish(topic, makeEvent({ data: { n: 2 } }));
      await expect.poll(() => received, { timeout: 5000 }).toEqual([1, 2]);
    }, 20_000);

    it('keeps streams persistent with streamIdleTtlMs: 0', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 0 });
      const publishTopic = `nottl-pub-${randomUUID()}`;
      const subscribeTopic = `nottl-sub-${randomUUID()}`;
      await ps.publish(publishTopic, makeEvent());
      await ps.subscribe(subscribeTopic, (_event, ack) => void ack?.());

      const inspector = await createInspector();
      // -1 = key exists with no TTL.
      expect(await inspector.pTTL(`mastra:topic:${publishTopic}`)).toBe(-1);
      expect(await inspector.pTTL(`mastra:topic:${subscribeTopic}`)).toBe(-1);
    }, 15_000);

    it('rejects an invalid streamIdleTtlMs (negative, NaN, Infinity, or non-integer)', () => {
      // Redis PEXPIRE requires an integer; a bad value would otherwise fail
      // silently on every publish and leave streams unbounded.
      for (const bad of [-1, NaN, Infinity, 1000.5]) {
        expect(() => new RedisStreamsPubSub({ url: REDIS_URL, streamIdleTtlMs: bad })).toThrow(/streamIdleTtlMs/);
      }
    });

    it('stamps a TTL when subscribe() creates the stream and nothing is ever published', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 60_000 });
      const topic = `ttl-subscribe-${randomUUID()}`;
      const streamKey = `mastra:topic:${topic}`;

      // Subscribe only — no publish. MKSTREAM creates the (empty) stream, and
      // without a TTL stamped in the same MULTI it would sit in Redis forever
      // (the NOGROUP recovery path never runs for a successfully created
      // group, and publish never happens to self-heal it).
      await ps.subscribe(topic, (_event, ack) => void ack?.());

      const inspector = await createInspector();
      const pttl = await inspector.pTTL(streamKey);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    }, 15_000);

    it('tolerates a second same-group subscriber (BUSYGROUP in the subscribe MULTI) and refreshes the TTL', async () => {
      const ps1 = createPubSub({ streamIdleTtlMs: 60_000 });
      const ps2 = createPubSub({ streamIdleTtlMs: 60_000 });
      const topic = `ttl-subscribe-race-${randomUUID()}`;
      const group = 'workers';
      const streamKey = `mastra:topic:${topic}`;
      const inspector = await createInspector();

      await ps1.subscribe(topic, (_event, ack) => void ack?.(), { group });
      // Age the TTL down so the second subscribe's refresh is observable.
      await inspector.pExpire(streamKey, 1000);

      // The second subscriber's XGROUP CREATE hits BUSYGROUP inside the MULTI
      // (a MultiErrorReply whose message does not contain "BUSYGROUP" — it
      // lives in err.replies). subscribe() must treat that as success, and the
      // PEXPIRE in the same transaction still applies.
      await expect(ps2.subscribe(topic, (_event, ack) => void ack?.(), { group })).resolves.not.toThrow();
      expect(await inspector.pTTL(streamKey)).toBeGreaterThan(5000);
    }, 15_000);

    it('refreshes the TTL on a nack retry republish', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 60_000, maxDeliveryAttempts: 3, redeliveryDelayMs: 0 });
      const topic = `ttl-nack-${randomUUID()}`;
      const inspector = await createInspector();
      const streamKey = `mastra:topic:${topic}`;

      let attempts = 0;
      await ps.subscribe(topic, (_event, ack, nack) => {
        attempts += 1;
        if (attempts === 1) {
          // Force the TTL down to simulate a retry landing near the end of the
          // original window, then nack so it is republished.
          void inspector.pExpire(streamKey, 1000).then(() => nack?.());
        } else {
          void ack?.();
        }
      });

      await ps.publish(topic, makeEvent());
      await expect.poll(() => attempts, { timeout: 5000 }).toBeGreaterThanOrEqual(2);

      // The republish must have refreshed the TTL well above the forced 1000ms.
      await expect.poll(async () => await inspector.pTTL(streamKey), { timeout: 3000 }).toBeGreaterThan(5000);
    }, 15_000);

    it('reapplies the TTL when the read loop recreates a deleted stream (no publish)', async () => {
      const ps = createPubSub({ streamIdleTtlMs: 60_000 });
      const topic = `ttl-recreate-${randomUUID()}`;
      const inspector = await createInspector();
      const streamKey = `mastra:topic:${topic}`;

      await ps.subscribe(topic, (_event, ack) => void ack?.());
      await ps.publish(topic, makeEvent());
      await expect.poll(async () => await inspector.exists(streamKey), { timeout: 5000 }).toBe(1);

      // Delete the stream; the read loop recreates the group via MKSTREAM. With
      // no publish afterwards, the recreated empty stream must still carry a TTL
      // (otherwise it would linger forever).
      await ps.clearTopic(topic);
      await expect.poll(async () => await inspector.pTTL(streamKey), { timeout: 5000 }).toBeGreaterThan(0);
    }, 15_000);

    it('tolerates same-group subscribers racing to recreate a deleted stream (BUSYGROUP in MULTI)', async () => {
      // Two subscribers in one consumer group: deleting the stream sends both
      // read loops into NOGROUP recovery, so the loser's XGROUP CREATE hits
      // BUSYGROUP — which, inside the recovery MULTI, surfaces as a
      // MultiErrorReply whose message does NOT contain "BUSYGROUP" (it lives in
      // err.replies). Recovery must treat that as success: no error logged, TTL
      // still applied, delivery resumed.
      const logged: string[] = [];
      const logger = {
        debug: (msg: unknown) => logged.push(String(msg)),
        warn: (msg: unknown) => logged.push(String(msg)),
      };
      const ps1 = createPubSub({ streamIdleTtlMs: 60_000, logger });
      const ps2 = createPubSub({ streamIdleTtlMs: 60_000, logger });
      const topic = `busygroup-${randomUUID()}`;
      const group = 'workers';
      const received: number[] = [];
      const cb: EventCallback = (event, ack) => {
        received.push((event.data as { n: number }).n);
        void ack?.();
      };
      await ps1.subscribe(topic, cb, { group });
      await ps2.subscribe(topic, cb, { group });

      await ps1.publish(topic, makeEvent({ data: { n: 1 } }));
      await expect.poll(() => received, { timeout: 5000 }).toContain(1);

      const inspector = await createInspector();
      const streamKey = `mastra:topic:${topic}`;
      await ps1.clearTopic(topic);

      // Both loops recover; the recreated stream carries a TTL and delivery works.
      await expect.poll(async () => await inspector.pTTL(streamKey), { timeout: 5000 }).toBeGreaterThan(0);
      await ps1.publish(topic, makeEvent({ data: { n: 2 } }));
      await expect.poll(() => received, { timeout: 5000 }).toContain(2);
      expect(logged.filter(m => m.includes('re-create failed'))).toEqual([]);
    }, 20_000);
  });

  describe('failure observability', () => {
    it('logs clearTopic failures at warn level instead of swallowing them silently', async () => {
      // Point at a port nobody listens on, with reconnection disabled so the
      // lazy connect fails fast. clearTopic must still resolve (callers invoke
      // it fire-and-forget) but the failure has to surface at warn — a failed
      // delete means the memory leak clearTopic exists to prevent is recurring.
      const port = await getFreePort();
      const warns: string[] = [];
      const ps = new RedisStreamsPubSub({
        url: `redis://127.0.0.1:${port}`,
        redisOptions: { socket: { reconnectStrategy: false } },
        logger: { warn: (msg: unknown) => warns.push(String(msg)) },
      });
      await expect(ps.clearTopic('some-topic')).resolves.toBeUndefined();
      expect(warns.some(m => m.includes('clearTopic failed'))).toBe(true);
    }, 15_000);
  });
});
