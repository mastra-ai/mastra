import type { EventCallback } from '@mastra/core/events';
import { describe, expect, it } from 'vitest';
import type { StreamsFixture } from './context';
import { collector, createContext, deferred, makeEvent, sleep, waitFor } from './context';
import { hold } from './proxy';

export function defineLeaseTests(fixture: StreamsFixture) {
  describe('leases', () => {
    const ctx = createContext(fixture);
    const key = 'resource-1\u0000thread-1';

    it('grants a free lease to exactly one of two racing instances', async () => {
      const [a, b] = [ctx.create(), ctx.create()];
      expect(await a.getLeaseOwner(key)).toBeUndefined();
      const results = await Promise.all([a.acquireLease(key, 'a', 5_000), b.acquireLease(key, 'b', 5_000)]);
      const winner = results.find(result => result.acquired)!;
      expect(results.filter(result => result.acquired)).toHaveLength(1);
      // The loser learns who holds it.
      expect(results.map(result => result.owner)).toEqual([winner.owner, winner.owner]);
      expect(await a.getLeaseOwner(key)).toBe(winner.owner);
    });

    it('refuses every operation of an owner that does not hold it', async () => {
      const [a, b] = [ctx.create(), ctx.create()];
      expect(await a.acquireLease(key, 'a', 5_000)).toEqual({ acquired: true, owner: 'a' });
      expect(await b.acquireLease(key, 'b', 5_000)).toEqual({ acquired: false, owner: 'a' });
      expect(await b.renewLease(key, 'b', 5_000)).toBe(false);
      expect(await b.transferLease(key, 'b', 'c', 5_000)).toBe(false);
      await b.releaseLease(key, 'b');
      expect(await a.getLeaseOwner(key)).toBe('a');
    });

    it('lets its owner release it, or hand it over without a gap', async () => {
      const pubsub = ctx.create();
      await pubsub.acquireLease(key, 'a', 5_000);
      expect(await pubsub.transferLease(key, 'a', 'b', 5_000)).toBe(true);
      expect(await pubsub.getLeaseOwner(key)).toBe('b');
      await pubsub.releaseLease(key, 'b');
      expect(await pubsub.getLeaseOwner(key)).toBeUndefined();
    });

    it.each(['acquire', 'renew', 'transfer'] as const)('starts a full new window on %s', async operation => {
      const pubsub = ctx.create();
      await pubsub.acquireLease(key, 'a', 300);
      await sleep(150);
      if (operation === 'acquire') {
        expect(await pubsub.acquireLease(key, 'a', 2_000)).toEqual({ acquired: true, owner: 'a' });
      } else if (operation === 'renew') {
        expect(await pubsub.renewLease(key, 'a', 2_000)).toBe(true);
      } else {
        expect(await pubsub.transferLease(key, 'a', 'b', 2_000)).toBe(true);
      }
      await sleep(300);
      expect(await pubsub.getLeaseOwner(key)).toBe(operation === 'transfer' ? 'b' : 'a');
    });

    it('expires, after which its old owner can neither renew nor transfer it', async () => {
      const [a, b] = [ctx.create(), ctx.create()];
      await a.acquireLease(key, 'a', 100);
      await sleep(200);
      expect(await a.renewLease(key, 'a', 1_000)).toBe(false);
      expect(await a.transferLease(key, 'a', 'c', 1_000)).toBe(false);
      expect(await a.getLeaseOwner(key)).toBeUndefined();
      expect(await b.acquireLease(key, 'b', 5_000)).toEqual({ acquired: true, owner: 'b' });
    });

    // A caller whose lease lapsed keeps waiting only if nobody else could have got it meanwhile.
    it('isUnavailableToAll is true while the server loads, and false for a dropped connection', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url });
      await pubsub.getLeaseOwner(key);
      const failure = () =>
        pubsub.getLeaseOwner(key).then(
          () => undefined,
          (error: unknown) => error,
        );

      const loading = proxy.refuse('LOADING server is loading the dataset in memory', 300);
      const refused = await failure();
      await loading;
      expect(refused).toBeInstanceOf(Error);
      expect(pubsub.isUnavailableToAll!(refused)).toBe(true);

      proxy.intercept = () => 'drop';
      const dropped = await failure();
      proxy.intercept = undefined;
      expect(dropped).toBeInstanceOf(Error);
      expect(pubsub.isUnavailableToAll!(dropped)).toBe(false);
    });

    // A run ending during shutdown releases its thread lease and nacks. The worker
    // that gets the redelivery must not find the lease still held.
    it('can still be released while close() is in progress', async () => {
      const proxy = await ctx.proxy();
      const a = ctx.create({ url: proxy.url, requestTimeoutMs: 10_000 });
      // close() waits for this read, which keeps it in progress until released.
      const reading = hold(proxy, ([name], connection) => name === 'XREADGROUP' && connection.index === 1, 'reply');
      await a.subscribe('busy', () => {});
      const [started, closing, settled] = [deferred(), deferred(), deferred()];
      const cb: EventCallback = async (_event, _ack, nack) => {
        await a.acquireLease(key, 'a', 30_000);
        started.resolve();
        await closing.promise;
        await a.releaseLease(key, 'a');
        await nack?.();
        settled.resolve();
      };
      await a.subscribe('workflows', cb, { group: 'workers' });
      await a.publish('workflows', makeEvent());
      await started.promise;
      await a.unsubscribe('workflows', cb);

      let closed = false;
      const close = a.close().then(() => (closed = true));
      closing.resolve();
      await settled.promise;
      expect(closed).toBe(false);
      reading.release();
      await close;
      // Once closed, a release must not connect again.
      const { length } = proxy.connections;
      await a.releaseLease(key, 'a');
      expect(proxy.connections).toHaveLength(length);

      const b = ctx.create();
      const redelivered = collector();
      await b.subscribe('workflows', redelivered.cb, { group: 'workers' });
      await waitFor(() => redelivered.events.length === 1);
      expect(redelivered.events[0]!.deliveryAttempt).toBe(2);
      expect(await b.acquireLease(key, 'b', 30_000)).toEqual({ acquired: true, owner: 'b' });
    });
  });
}
