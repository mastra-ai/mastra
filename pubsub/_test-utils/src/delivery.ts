import type { EventCallback } from '@mastra/core/events';
import { describe, expect, it } from 'vitest';
import type { StreamsFixture } from './context';
import { collector, createContext, makeEvent, sleep, waitFor } from './context';

export function defineDeliveryTests(fixture: StreamsFixture) {
  describe('delivery', () => {
    const ctx = createContext(fixture);

    it('reports pull delivery without numeric offsets', () => {
      const pubsub = ctx.create();
      expect(pubsub.supportedModes).toEqual(['pull']);
      expect(pubsub.supportsOffsets).toBe(false);
    });

    describe('consumer groups', () => {
      it('delivers each event to exactly one subscriber in a group, and to every group', async () => {
        const pubsub = ctx.create({ blockMs: 200 });
        const [a, b, other] = [collector(), collector(), collector()];
        await pubsub.subscribe('topic', a.cb, { group: 'workers' });
        await pubsub.subscribe('topic', b.cb, { group: 'workers' });
        await ctx.create().subscribe('topic', other.cb, { group: 'audit' });

        for (let i = 0; i < 6; i++) await pubsub.publish('topic', makeEvent());

        await waitFor(() => a.events.length + b.events.length >= 6 && other.events.length >= 6);
        await sleep(300);
        expect(a.events.length).toBeGreaterThan(0);
        expect(b.events.length).toBeGreaterThan(0);
        const ids = [...a.events, ...b.events].map(event => event.id);
        expect(ids).toHaveLength(6);
        expect(new Set(ids).size).toBe(6);
        expect(other.events).toHaveLength(6);
      });

      it('gives a new group the events published before it existed, or none of them with startFrom latest', async () => {
        await ctx.create().publish('topic', makeEvent({ type: 'backlog' }));
        const consumer = ctx.create();
        const [earliest, latest] = [collector(), collector()];
        await consumer.subscribe('topic', earliest.cb, { group: 'late' });
        await consumer.subscribe('topic', latest.cb, { group: 'live-tail', startFrom: 'latest' });
        await waitFor(() => earliest.events.length === 1);
        await sleep(300);
        expect(latest.events).toEqual([]);

        await ctx.create().publish('topic', makeEvent({ type: 'live' }));
        await waitFor(() => latest.events.length === 1 && earliest.events.length === 2);
        expect(latest.types()).toEqual(['live']);
        expect(earliest.types()).toEqual(['backlog', 'live']);
      });

      it.each(['earliest', 'latest'] as const)('keeps the position of an existing group with %s', async startFrom => {
        const pubsub = ctx.create();
        await pubsub.publish('topic', makeEvent({ type: 'before' }));
        await ctx.command('XGROUP', 'CREATE', ctx.key('topic'), 'existing', '$');
        await pubsub.publish('topic', makeEvent({ type: 'while-detached' }));

        const received = collector();
        await pubsub.subscribe('topic', received.cb, { group: 'existing', startFrom });
        await waitFor(() => received.events.length >= 1);
        await sleep(200);
        expect(received.types()).toEqual(['while-detached']);
      });
    });

    describe('subscribers without a group', () => {
      it('receives only its own topics, also when one callback has two', async () => {
        const pubsub = ctx.create();
        const both = collector();
        const onlyB = collector();
        await pubsub.subscribe('a', both.cb);
        await pubsub.subscribe('b', both.cb);
        await pubsub.subscribe('b', onlyB.cb);
        await pubsub.publish('a', makeEvent({ type: 'a-1' }));
        await pubsub.publish('b', makeEvent({ type: 'b-1' }));
        await waitFor(() => both.events.length === 2 && onlyB.events.length === 1);

        await pubsub.unsubscribe('a', both.cb);
        await pubsub.publish('a', makeEvent({ type: 'a-2' }));
        await pubsub.publish('b', makeEvent({ type: 'b-2' }));
        await waitFor(() => both.events.length === 3);
        await sleep(300);
        expect(both.types().sort()).toEqual(['a-1', 'b-1', 'b-2']);
        expect(onlyB.types()).toEqual(['b-1', 'b-2']);
      });

      // Each reader is a connection, and a few hundred idle sessions used up a server's limit.
      it('shares one reader and one consumer group per topic, and keeps grouped readers separate', async () => {
        const proxy = await ctx.proxy();
        const pubsub = ctx.create({ url: proxy.url });
        const open = () => proxy.connections.filter(connection => !connection.closed).length;
        const subs = Array.from({ length: 5 }, collector);
        await Promise.all(subs.map(sub => pubsub.subscribe('topic', sub.cb)));
        await pubsub.subscribe('topic', subs[0]!.cb);
        expect(open()).toBe(2); // writer and one reader
        expect(await ctx.groups('topic')).toHaveLength(1);

        await pubsub.publish('topic', makeEvent());
        await waitFor(() => subs.every(sub => sub.events.length === 1));
        await sleep(200);
        expect(subs.every(sub => sub.events.length === 1)).toBe(true);
        expect(await ctx.pending('topic', (await ctx.groups('topic'))[0]!)).toEqual([]);

        await pubsub.subscribe('other', collector().cb);
        expect(open()).toBe(3);
        await pubsub.subscribe('topic', collector().cb, { group: 'workers' });
        await pubsub.subscribe('topic', collector().cb, { group: 'workers' });
        expect(open()).toBe(5);
        expect(await ctx.groups('topic')).toHaveLength(2);
      });

      it('keeps delivering until the last subscriber leaves, then releases the reader and group', async () => {
        const proxy = await ctx.proxy();
        const pubsub = ctx.create({ url: proxy.url });
        const subs = Array.from({ length: 4 }, collector);
        for (const sub of subs) await pubsub.subscribe('topic', sub.cb);

        for (const sub of subs.slice(1)) await pubsub.unsubscribe('topic', sub.cb);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => subs[0]!.events.length === 1);
        expect(subs.slice(1).flatMap(sub => sub.events)).toEqual([]);

        await pubsub.unsubscribe('topic', subs[0]!.cb);
        expect(await ctx.groups('topic')).toEqual([]);
        // GLIDE drops the socket up to 3 seconds after its close() returns.
        await waitFor(() => proxy.connections[1]!.closed);
      });

      it('replays existing entries to a later subscriber without duplicates, or skips them with latest', async () => {
        const pubsub = ctx.create();
        const [first, earliest, latest] = [collector(), collector(), collector()];
        await pubsub.subscribe('topic', first.cb);
        await pubsub.publish('topic', makeEvent({ type: 'e1' }));
        await pubsub.publish('topic', makeEvent({ type: 'e2' }));
        await waitFor(() => first.events.length === 2);

        await pubsub.subscribe('topic', earliest.cb);
        await pubsub.subscribe('topic', latest.cb, { startFrom: 'latest' });
        await pubsub.publish('topic', makeEvent({ type: 'e3' }));
        await waitFor(() => [first, earliest].every(sub => sub.events.length >= 3) && latest.events.length >= 1);
        await sleep(300);
        expect(first.types()).toEqual(['e1', 'e2', 'e3']);
        expect(earliest.types()).toEqual(['e1', 'e2', 'e3']);
        expect(latest.types()).toEqual(['e3']);
        expect(await ctx.pending('topic', (await ctx.groups('topic'))[0]!)).toEqual([]);
      });

      // A nack stores the event as a new entry, which every subscriber reads.
      it('redelivers a nacked event to every subscriber once', async () => {
        const pubsub = ctx.create({ redeliveryDelayMs: 20 });
        const acking = collector();
        const nacking: number[] = [];
        await pubsub.subscribe('topic', acking.cb);
        await pubsub.subscribe('topic', async (event, ack, nack) => {
          nacking.push(event.deliveryAttempt!);
          await (event.deliveryAttempt === 1 ? nack?.() : ack?.());
        });
        await pubsub.publish('topic', makeEvent());

        await waitFor(() => nacking.length === 2 && acking.events.length === 2);
        await sleep(300);
        expect(acking.events.map(event => event.deliveryAttempt)).toEqual([1, 2]);
        expect(nacking).toEqual([1, 2]);
        expect(await ctx.length('topic')).toBe(2);
        expect(await ctx.pending('topic', (await ctx.groups('topic'))[0]!)).toEqual([]);
      });

      it('settles an entry when the subscriber that never acked it leaves', async () => {
        const pubsub = ctx.create();
        const acking = collector();
        let held = false;
        const hangs: EventCallback = () => void (held = true);
        await pubsub.subscribe('topic', acking.cb);
        await pubsub.subscribe('topic', hangs);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => held && acking.events.length === 1);
        const [group] = await ctx.groups('topic');
        expect(await ctx.pending('topic', group!)).toHaveLength(1);

        await pubsub.unsubscribe('topic', hangs);
        await waitFor(async () => (await ctx.pending('topic', group!)).length === 0);
      });

      it('opens a fresh reader for a subscriber arriving while the last one leaves', async () => {
        const pubsub = ctx.create();
        const [leaving, arriving] = [collector(), collector()];
        await pubsub.subscribe('topic', leaving.cb);
        await Promise.all([
          pubsub.unsubscribe('topic', leaving.cb),
          pubsub.subscribe('topic', arriving.cb, { startFrom: 'latest' }),
        ]);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => arriving.events.length === 1);
        expect(await ctx.groups('topic')).toHaveLength(1);
      });
    });
  });
}
