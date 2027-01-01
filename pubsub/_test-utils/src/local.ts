import type { Event, EventCallback } from '@mastra/core/events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StreamsFixture, StreamsPubSub } from './context';
import { collector, createContext, makeEvent, sleep, waitFor } from './context';
import { hold } from './proxy';

/** `localOnly` events stay in the process, so the transport has to redeliver them itself. */
export function defineLocalTests(fixture: StreamsFixture) {
  describe('localOnly', () => {
    const ctx = createContext(fixture);
    const create = (redeliveryDelayMs = 50, extra = {}) =>
      ctx.create({ redeliveryDelayMs, reclaimIntervalMs: 0, ...extra });
    const publish = (pubsub: StreamsPubSub, data: unknown = {}) =>
      pubsub.publish('topic', makeEvent({ data }), { localOnly: true });
    const nacks = () => vi.fn<EventCallback>(async (_event, _ack, nack) => nack!());

    afterEach(() => {
      vi.useRealTimers();
    });

    it('hands the live payload to this process only, and nothing after unsubscribe', async () => {
      const pubsub = ctx.create();
      const [local, remote] = [collector(), collector()];
      await pubsub.subscribe('topic', local.cb);
      await ctx.create().subscribe('topic', remote.cb);
      const payload = new Map([['serialized', 'lost']]);

      await publish(pubsub, payload);
      expect(local.events.map(event => event.data)).toEqual([payload]);
      expect(local.events[0]!.data).toBe(payload);
      await pubsub.unsubscribe('topic', local.cb);
      await publish(pubsub);

      await sleep(250);
      expect(local.events).toHaveLength(1);
      expect(remote.events).toEqual([]);
      expect(await ctx.length('topic')).toBe(0);
    });

    it('backs off only the callback that failed, with the same event and payload', async () => {
      const pubsub = create(100);
      const payload = new Map();
      const seen: Array<{ event: Event; at: number }> = [];
      const other = collector();
      await pubsub.subscribe(
        'topic',
        async (event, ack, nack) => {
          seen.push({ event, at: performance.now() });
          await (seen.length < 3 ? nack!() : ack!());
        },
        { group: 'retry' },
      );
      await pubsub.subscribe('topic', other.cb, { group: 'other' });

      await publish(pubsub, payload);
      await waitFor(() => seen.length === 3);
      expect(seen.map(({ event }) => event.deliveryAttempt)).toEqual([1, 2, 3]);
      expect(seen[1]!.at - seen[0]!.at).toBeGreaterThanOrEqual(95);
      expect(seen[2]!.at - seen[1]!.at).toBeGreaterThanOrEqual(195);
      for (const { event } of seen) {
        expect(event.id).toBe(seen[0]!.event.id);
        expect(event.createdAt).toBe(seen[0]!.event.createdAt);
        expect(event.data).toBe(payload);
      }
      expect(other.events.map(event => event.deliveryAttempt)).toEqual([1]);
      await sleep(500);
      expect(seen).toHaveLength(3);
    });

    it.each(['throw', 'reject'] as const)('redelivers to a handler that fails with a %s', async mode => {
      const pubsub = create();
      const cb = vi.fn(() => {
        if (cb.mock.calls.length > 1) return Promise.resolve();
        if (mode === 'throw') throw new Error('transient');
        return Promise.reject(new Error('transient'));
      });
      await pubsub.subscribe('topic', cb);
      await publish(pubsub);
      await waitFor(() => cb.mock.calls.length === 2);
      // Returning without settling is not a failure.
      await sleep(300);
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it.each([
      { first: 'ack', then: 'nack', deliveries: 1 },
      { first: 'ack', then: 'throw', deliveries: 1 },
      { first: 'nack', then: 'ack', deliveries: 2 },
      { first: 'nack', then: 'nack', deliveries: 2 },
      { first: 'nack', then: 'throw', deliveries: 2 },
    ])('settles once for $first then $then', async ({ first, then, deliveries }) => {
      const pubsub = create(50, { maxDeliveryAttempts: 2 });
      const cb = vi.fn<EventCallback>(async (_event, ack, nack) => {
        await (first === 'ack' ? ack!() : nack!());
        if (then === 'throw') throw new Error('after settlement');
        await (then === 'ack' ? ack!() : nack!());
      });
      await pubsub.subscribe('topic', cb);
      await publish(pubsub);
      await sleep(400);
      expect(cb).toHaveBeenCalledTimes(deliveries);
    });

    it.each([1, 3])('drops the event after maxDeliveryAttempts=%s with one warning', async cap => {
      const warn = vi.fn();
      const pubsub = create(20, { maxDeliveryAttempts: cap, logger: { warn } });
      const cb = nacks();
      await pubsub.subscribe('topic', cb);
      await publish(pubsub);
      await sleep(400);
      expect(cb.mock.calls.map(([event]) => event.deliveryAttempt)).toEqual([1, 2, 3].slice(0, cap));
      expect(warn.mock.calls.filter(([message]) => message.includes('dropping local event'))).toHaveLength(1);
    });

    it('doubles the delay up to 30 seconds and never stops with maxDeliveryAttempts Infinity', async () => {
      const pubsub = create(1_000, { maxDeliveryAttempts: Infinity });
      const cb = nacks();
      await pubsub.subscribe('topic', cb);
      // Faked once the reader is up; local delivery makes no server call.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await publish(pubsub);
      await vi.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000 + 8_000 + 16_000);
      expect(cb).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(cb).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(cb).toHaveBeenCalledTimes(7);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(cb).toHaveBeenCalledTimes(8);
      vi.useRealTimers();
    });

    it.each(['close', 'unsubscribe'] as const)('cancels every pending retry on %s', async action => {
      const pubsub = create(200);
      const cb = nacks();
      await pubsub.subscribe('topic', cb);
      await publish(pubsub);
      await publish(pubsub);
      await (action === 'close' ? pubsub.close() : pubsub.unsubscribe('topic', cb));
      await sleep(600);
      expect(cb).toHaveBeenCalledTimes(2);
    });

    it('cancels retries and removes the registration when subscribe fails', async () => {
      const proxy = await ctx.proxy();
      const connecting = hold(proxy, (_command, connection) => connection.index === 1);
      const pubsub = create(1_500, { url: proxy.url, connectTimeoutMs: 500 });
      const cb = nacks();
      const failed = expect(pubsub.subscribe('topic', cb, { group: 'retry' })).rejects.toThrow();
      await connecting.reached;
      // Registered before the reader is up, so this is delivered and its retry scheduled.
      await publish(pubsub);
      expect(cb).toHaveBeenCalledTimes(1);
      void proxy.refuseNew();
      proxy.connections[1]!.destroy();
      await failed;

      await publish(pubsub);
      await sleep(1_600);
      expect(cb).toHaveBeenCalledTimes(1);
    });

    describe.each(['close', 'unsubscribe', 'resubscribe'] as const)('after %s', action => {
      it.each(['rejection', 'nack'] as const)('ignores a late %s', async mode => {
        const pubsub = create();
        let fail!: () => unknown;
        const cb = vi.fn<EventCallback>((_event, _ack, nack) => {
          if (mode === 'nack') return void (fail = nack!);
          return new Promise<void>((_resolve, reject) => (fail = () => reject(new Error('late'))));
        });
        await pubsub.subscribe('topic', cb);
        await publish(pubsub);
        await (action === 'close' ? pubsub.close() : pubsub.unsubscribe('topic', cb));
        if (action === 'resubscribe') await pubsub.subscribe('topic', cb);
        await fail();
        await sleep(300);
        expect(cb).toHaveBeenCalledTimes(1);
      });
    });
  });
}
