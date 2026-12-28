import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from './client';
import type { ValkeyClientType } from './client';
import type { ValkeyStreamsPubSubConfig } from './index';
import { ValkeyStreamsPubSub } from './index';

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

// Lets a test hold or fail one call on the clients the pubsub creates, without
// reaching into private fields.
const hooks = vi.hoisted(() => ({ wrap: undefined as undefined | ((client: any) => any) }));
vi.mock('./client', async importOriginal => {
  const mod = await importOriginal<typeof import('./client')>();
  return {
    ...mod,
    createClient: (options: Parameters<typeof mod.createClient>[0]) => {
      const client = mod.createClient(options);
      return hooks.wrap ? hooks.wrap(client) : client;
    },
  };
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * `localOnly` events never touch Valkey, so a handler that fails on one used to
 * lose it: only `uncappedEventTypes` were retried, and a rejection was only
 * logged. These pin that a local nack, throw or rejection redelivers to the
 * same callback with backoff, bounded by `maxDeliveryAttempts`, and that
 * nothing redelivers once the registration is gone.
 */
describe('local-only redelivery', () => {
  let admin: ValkeyClientType;
  let pubsubs: ValkeyStreamsPubSub[] = [];

  beforeAll(async () => {
    admin = createClient({ url: VALKEY_URL });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.quit();
  });
  afterEach(async () => {
    vi.useRealTimers();
    hooks.wrap = undefined;
    await Promise.allSettled(pubsubs.map(ps => ps.close()));
    pubsubs = [];
  });

  function createPubSub(config: ValkeyStreamsPubSubConfig = {}) {
    const keyPrefix = `local-redelivery-${randomUUID()}`;
    const ps = new ValkeyStreamsPubSub({
      url: VALKEY_URL,
      keyPrefix,
      blockMs: 200,
      reclaimIntervalMs: 0,
      redeliveryDelayMs: 50,
      ...config,
    });
    pubsubs.push(ps);
    return { ps, keyPrefix };
  }

  const publish = (ps: ValkeyStreamsPubSub, data: unknown = {}) =>
    ps.publish('topic', { type: 'test', runId: 'run', data }, { localOnly: true });

  it('backs off only the failed callback, preserving identity and live payloads', async () => {
    const { ps, keyPrefix } = createPubSub({ redeliveryDelayMs: 100 });
    class Payload {
      value() {
        return 'live';
      }
    }
    const payload = new Payload();
    const seen: Array<{ event: Event; at: number }> = [];
    const cb: EventCallback = async (event, ack, nack) => {
      seen.push({ event, at: performance.now() });
      if (seen.length < 3) await nack!();
      else await ack!();
    };
    const other = vi.fn<EventCallback>(async (_event, ack) => ack!());
    await ps.subscribe('topic', cb, { group: 'retry' });
    await ps.subscribe('topic', other, { group: 'other' });

    await publish(ps, payload);
    await expect.poll(() => seen.length).toBe(3);

    expect(seen.map(s => s.event.deliveryAttempt)).toEqual([1, 2, 3]);
    // 100ms, then doubled. A few ms of slack for timer granularity.
    expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(95);
    expect(seen[2]!.at - seen[1]!.at).toBeGreaterThanOrEqual(195);
    for (const { event } of seen) {
      expect(event.id).toBe(seen[0]!.event.id);
      expect(event.createdAt).toBe(seen[0]!.event.createdAt);
      expect(event.data).toBe(payload);
      expect(event.data).toBeInstanceOf(Payload);
    }
    expect(other).toHaveBeenCalledTimes(1);
    expect(other.mock.calls[0]![0].deliveryAttempt).toBe(1);
    // The retries stayed in process: nothing was written to the stream.
    expect(Number(await admin.command(['XLEN', `${keyPrefix}:topic`]))).toBe(0);

    await sleep(500);
    expect(seen).toHaveLength(3);
  });

  it.each(['throw', 'reject'] as const)('redelivers to a handler that fails with a %s', async mode => {
    const { ps } = createPubSub();
    const attempts: number[] = [];
    const cb = vi.fn((event: Event) => {
      attempts.push(event.deliveryAttempt ?? 1);
      if (attempts.length > 1) return Promise.resolve();
      if (mode === 'throw') throw new Error('transient');
      return Promise.reject(new Error('transient'));
    });
    await ps.subscribe('topic', cb);

    await publish(ps);
    await expect.poll(() => attempts).toEqual([1, 2]);
    // Returning without settling is not a failure, so nothing more is redelivered.
    await sleep(300);
    expect(attempts).toEqual([1, 2]);
  });

  it.each(['ack-nack', 'nack-ack', 'nack-nack', 'ack-throw', 'nack-reject'])('settles once for %s', async mode => {
    // A cap of 2 bounds the nack-first modes to one redelivery.
    const { ps } = createPubSub({ maxDeliveryAttempts: 2 });
    const cb = vi.fn<EventCallback>(async (_event, ack, nack) => {
      if (mode.startsWith('ack')) await ack!();
      else await nack!();
      if (mode.endsWith('nack')) await nack!();
      if (mode.endsWith('ack') && mode !== 'nack-nack') await ack!();
      if (mode.endsWith('throw') || mode.endsWith('reject')) throw new Error('after settlement');
    });
    await ps.subscribe('topic', cb);

    await publish(ps);
    await sleep(400);
    expect(cb).toHaveBeenCalledTimes(mode.startsWith('ack') ? 1 : 2);
  });

  it('cancels local retries and removes the registration when subscribe fails', async () => {
    let fail!: (err: Error) => void;
    const connectFailed = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    let connecting!: () => void;
    const readerConnecting = new Promise<void>(resolve => {
      connecting = resolve;
    });
    let writerSeen = false;
    // Hold the reader's connect, then fail it, as a server that went away
    // mid-subscribe would.
    hooks.wrap = (client: ValkeyClientType) => {
      if (!writerSeen) {
        writerSeen = true;
        return client;
      }
      hooks.wrap = undefined;
      client.connect = async () => {
        connecting();
        await connectFailed;
      };
      return client;
    };
    const { ps } = createPubSub({ redeliveryDelayMs: 200 });
    const cb = vi.fn<EventCallback>(async (_event, _ack, nack) => nack!());

    const subscribing = ps.subscribe('topic', cb, { group: 'retry' });
    const failed = expect(subscribing).rejects.toThrow('connection lost');
    await readerConnecting;
    // Registered for local delivery before the reader is up, so this is
    // delivered and nacked, scheduling a retry.
    await publish(ps);
    expect(cb).toHaveBeenCalledTimes(1);
    fail(new Error('connection lost'));
    await failed;

    await publish(ps);
    await sleep(500);
    expect(cb).toHaveBeenCalledTimes(1);

    await ps.subscribe('topic', cb, { group: 'retry' });
    await publish(ps);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('cancels all concurrent event retries for a registration', async () => {
    const { ps } = createPubSub({ redeliveryDelayMs: 200 });
    const cb = vi.fn<EventCallback>(async (_event, _ack, nack) => nack!());
    await ps.subscribe('topic', cb);
    await publish(ps);
    await publish(ps);
    expect(cb).toHaveBeenCalledTimes(2);

    await ps.unsubscribe('topic', cb);
    await sleep(600);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it.each([1, 3])('drops a local event after maxDeliveryAttempts=%s', async cap => {
    const warns: string[] = [];
    const { ps } = createPubSub({
      maxDeliveryAttempts: cap,
      redeliveryDelayMs: 20,
      logger: { debug: () => {}, warn: (msg: unknown) => void warns.push(String(msg)) },
    });
    const attempts: number[] = [];
    await ps.subscribe('topic', async (event, _ack, nack) => {
      attempts.push(event.deliveryAttempt ?? 1);
      await nack!();
    });

    await publish(ps);
    await expect.poll(() => attempts.length).toBe(cap);
    // 20 + 40 + 80ms would have delivered three more by now.
    await sleep(400);
    expect(attempts).toEqual(Array.from({ length: cap }, (_, i) => i + 1));
    expect(warns.filter(w => w.includes('dropping local event after max delivery attempts'))).toHaveLength(1);
  });

  it('doubles the delay up to 30s and keeps redelivering with maxDeliveryAttempts: Infinity', async () => {
    const { ps } = createPubSub({ maxDeliveryAttempts: Infinity, redeliveryDelayMs: 1000 });
    const cb = vi.fn<EventCallback>(async (_event, _ack, nack) => nack!());
    await ps.subscribe('topic', cb);
    // Faked only once the reader is up; local delivery itself makes no Valkey call.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await publish(ps);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000);
    expect(cb).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(cb).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(cb).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cb).toHaveBeenCalledTimes(8);
    expect(cb.mock.calls.map(([event]) => event.deliveryAttempt)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    vi.useRealTimers();
  });

  it.each(['close', 'unsubscribe'] as const)('cancels pending retries on %s', async action => {
    const { ps } = createPubSub({ redeliveryDelayMs: 200 });
    const cb = vi.fn<EventCallback>(async (_event, _ack, nack) => nack!());
    await ps.subscribe('topic', cb);
    await publish(ps);
    expect(cb).toHaveBeenCalledTimes(1);

    await (action === 'close' ? ps.close() : ps.unsubscribe('topic', cb));
    await sleep(600);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'unsubscribe', 'resubscribe'] as const)('ignores a late rejection after %s', async action => {
    const { ps } = createPubSub();
    let reject!: (error: Error) => void;
    const cb = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        }),
    );
    await ps.subscribe('topic', cb);
    await publish(ps);
    if (action === 'close') await ps.close();
    else await ps.unsubscribe('topic', cb);
    if (action === 'resubscribe') await ps.subscribe('topic', cb);

    reject(new Error('late failure'));
    await sleep(300);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'unsubscribe', 'resubscribe'] as const)('ignores a late nack after %s', async action => {
    const { ps } = createPubSub();
    let lateNack!: () => Promise<void>;
    const cb = vi.fn<EventCallback>((_event, _ack, nack) => {
      lateNack = nack!;
    });
    await ps.subscribe('topic', cb);
    await publish(ps);
    if (action === 'close') await ps.close();
    else await ps.unsubscribe('topic', cb);
    if (action === 'resubscribe') await ps.subscribe('topic', cb);

    await lateNack();
    await sleep(300);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
