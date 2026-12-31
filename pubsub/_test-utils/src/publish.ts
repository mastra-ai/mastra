import { describe, expect, it } from 'vitest';
import type { StreamsContext, StreamsFixture } from './context';
import { collector, createContext, makeEvent, sleep, waitFor } from './context';
import { dropFirstWrite, hold } from './proxy';

// `workflows` deletes handled events, so its publish is one script; any other
// topic publishes in a transaction.
const TOPICS = ['topic', 'workflows'] as const;

async function subscribed(ctx: StreamsContext, topic: string) {
  const received = collector();
  await ctx.create().subscribe(topic, received.cb);
  return received;
}

export function definePublishTests(fixture: StreamsFixture) {
  describe('publish', () => {
    const ctx = createContext(fixture);

    // No client resends the write that was in flight on a dropped connection.
    describe.each(TOPICS)('to %s over a connection that drops', topic => {
      it('delivers the event when the server never got the write', async () => {
        const proxy = await ctx.proxy();
        const drop = dropFirstWrite(proxy, 'before');
        const received = await subscribed(ctx, topic);

        await ctx.create({ url: proxy.url }).publish(topic, makeEvent({ data: { n: 1 } }));

        expect(drop.dropped).toBe(true);
        await waitFor(() => received.events.length > 0);
        await sleep(300);
        expect(received.events.map(event => event.data)).toEqual([{ n: 1 }]);
      });

      it('delivers the event twice with one event id when only the reply was lost', async () => {
        const proxy = await ctx.proxy();
        const drop = dropFirstWrite(proxy, 'after');
        const received = await subscribed(ctx, topic);

        await ctx.create({ url: proxy.url }).publish(topic, makeEvent({ data: { n: 1 } }));

        expect(drop.dropped).toBe(true);
        await waitFor(() => received.events.length >= 2);
        expect(new Set(received.events.map(event => event.id)).size).toBe(1);
        expect(received.events.map(event => event.data)).toEqual([{ n: 1 }, { n: 1 }]);
      });
    });

    it('delivers an event published while the server was unreachable', async () => {
      const proxy = await ctx.proxy();
      const received = await subscribed(ctx, 'topic');
      const publisher = ctx.create({ url: proxy.url });
      await publisher.publish('topic', makeEvent({ runId: 'before-outage' }));

      await proxy.stop();
      const publishing = publisher.publish('topic', makeEvent({ runId: 'during-outage' }));
      await sleep(1_000);
      await proxy.start();

      await publishing;
      await waitFor(() => received.runIds().includes('during-outage'));
      expect([...new Set(received.runIds())]).toEqual(['before-outage', 'during-outage']);
    });

    it('recovers both the publisher and a subscriber after the server closes their connections', async () => {
      const proxy = await ctx.proxy();
      const uncaught: unknown[] = [];
      const onUncaught = (error: unknown) => uncaught.push(error);
      process.on('uncaughtException', onUncaught);
      try {
        const pubsub = ctx.create({ url: proxy.url });
        const received = collector();
        await pubsub.subscribe('topic', received.cb);
        await pubsub.publish('topic', makeEvent({ runId: 'before' }));
        await waitFor(() => received.events.length === 1);

        proxy.sever();
        await sleep(300);
        await pubsub.publish('topic', makeEvent({ runId: 'after' }));

        await waitFor(() => received.runIds().includes('after'));
        expect(uncaught).toEqual([]);
      } finally {
        process.off('uncaughtException', onUncaught);
      }
    });

    // A busy server answers late but still runs what it was sent, so sending
    // the event again would append one copy per attempt.
    it.each(TOPICS)('appends the event to %s once while the server is too busy to answer', async topic => {
      const proxy = await ctx.proxy();
      // A named group keeps the entry on `workflows`.
      await ctx.command('XGROUP', 'CREATE', ctx.key(topic), 'workers', '$', 'MKSTREAM');
      const publisher = ctx.create({ url: proxy.url });
      await publisher.publish(topic, makeEvent({ runId: 'before-stall' }));

      const stall = hold(proxy, () => true);
      const publishing = publisher.publish(topic, makeEvent({ runId: 'during-stall' }));
      await sleep(1_400);
      stall.release();
      await publishing;
      await sleep(300);

      expect((await ctx.entries(topic)).map(({ event }) => event.runId)).toEqual(['before-stall', 'during-stall']);
    });

    // LOADING reaches an open connection when a replica starts a full resync.
    // The others are what a cluster or a proxy answers during a failover, where
    // a lost terminal event leaves the run looking stuck (#32977).
    describe.each(TOPICS)('to %s answered with an error a later attempt gets past', topic => {
      it.each([
        'LOADING server is loading the dataset in memory',
        'READONLY You cannot write against a read only replica.',
        'MOVED 3999 127.0.0.1:6381',
        'ASK 3999 127.0.0.1:6381',
        'TRYAGAIN Multiple keys request during rehashing of slot',
        'CLUSTERDOWN The cluster is down',
        'MASTERDOWN Link with MASTER is down and replica-serve-stale-data is set to no',
        'ERR server closed connection',
      ])('delivers the event once after %s', async reply => {
        const proxy = await ctx.proxy();
        const received = await subscribed(ctx, topic);
        const publisher = ctx.create({ url: proxy.url });
        await publisher.publish(topic, makeEvent({ type: 'warmup' }));

        const window = proxy.refuse(reply, 700);
        await publisher.publish(topic, makeEvent({ type: 'finish' }));
        await window;

        expect(proxy.refused).toContain(topic === 'workflows' ? 'EVAL' : 'XADD');
        await waitFor(() => received.events.length >= 2);
        await sleep(100);
        expect(received.types()).toEqual(['warmup', 'finish']);
      });
    });

    it('delivers an event published while a restarted server loads its dataset', async () => {
      const proxy = await ctx.proxy();
      const received = await subscribed(ctx, 'topic');
      const publisher = ctx.create({ url: proxy.url });
      await publisher.publish('topic', makeEvent({ runId: 'before-restart' }));

      const loading = proxy.restart('LOADING server is loading the dataset in memory', 1_500);
      await publisher.publish('topic', makeEvent({ runId: 'while-loading' }));
      await loading;

      expect(proxy.refused).not.toEqual([]);
      await waitFor(() => received.runIds().includes('while-loading'));
      expect([...new Set(received.runIds())]).toEqual(['before-restart', 'while-loading']);
    });

    it.each(TOPICS)('rejects at once when the %s stream key holds a string', async topic => {
      await ctx.command('SET', ctx.key(topic), 'not a stream');
      const startedAt = Date.now();
      const error = await ctx
        .create({ publishRetryBudgetMs: 5_000 })
        .publish(topic, makeEvent())
        .then(
          () => undefined,
          (reason: Error & { replies?: unknown[] }) => reason,
        );
      // `redis` reports what failed inside a transaction in `replies`.
      expect([error, ...(error?.replies ?? [])].map(String).join()).toContain('WRONGTYPE');
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    });

    it('resolves flush() only once the publishes in progress are stored', async () => {
      const pubsub = ctx.create();
      const publishing = ['a', 'b', 'c'].map(type => pubsub.publish('topic', makeEvent({ type })));
      await pubsub.flush();
      expect(await ctx.length('topic')).toBe(3);
      await Promise.all(publishing);
    });

    describe('publishRetryBudgetMs', () => {
      // An attempt parked in the client never settles, so the budget has to cut it short.
      it('rejects with PublishRetryBudgetExhaustedError once the budget runs out', async () => {
        const proxy = await ctx.proxy();
        const drop = dropFirstWrite(proxy, 'before', { stayDown: true });
        const publisher = ctx.create({ url: proxy.url, publishRetryBudgetMs: 2_000, requestTimeoutMs: 10_000 });

        const startedAt = Date.now();
        await expect(publisher.publish('topic', makeEvent())).rejects.toMatchObject({
          name: 'PublishRetryBudgetExhaustedError',
        });
        const elapsed = Date.now() - startedAt;

        expect(drop.dropped).toBe(true);
        expect(elapsed).toBeGreaterThanOrEqual(1_990);
        expect(elapsed).toBeLessThan(3_000);
      });

      // The wait between attempts is 250 ms. It used to run in full.
      it('rejects at a budget shorter than the retry delay, not after a full delay', async () => {
        const proxy = await ctx.proxy();
        const drop = dropFirstWrite(proxy, 'before', { stayDown: true });
        const publisher = ctx.create({ url: proxy.url, publishRetryBudgetMs: 100 });
        // Connect first, so the measurement holds only the publish.
        await publisher.getLeaseOwner('warmup');

        const startedAt = Date.now();
        await expect(publisher.publish('topic', makeEvent())).rejects.toThrow();
        expect(drop.dropped).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(220);
      });

      it('makes exactly one attempt with a budget of 0', async () => {
        const proxy = await ctx.proxy();
        const drop = dropFirstWrite(proxy, 'before');
        const received = await subscribed(ctx, 'topic');
        const publisher = ctx.create({ url: proxy.url, publishRetryBudgetMs: 0 });

        await expect(publisher.publish('topic', makeEvent({ runId: 'dropped' }))).rejects.toThrow();
        expect(drop.dropped).toBe(true);
        // The proxy is reachable again at once, so a retry would have delivered.
        await sleep(700);
        expect(received.events).toEqual([]);

        // It used to be spent before the first attempt, so healthy publishes failed too.
        await ctx.create({ publishRetryBudgetMs: 0 }).publish('topic', makeEvent({ runId: 'healthy' }));
        await waitFor(() => received.events.length > 0);
        expect(received.runIds()).toEqual(['healthy']);
      });

      // Node turns a timer delay it cannot represent into 1 ms, which would cut off healthy publishes.
      it('accepts only what a timer can hold', () => {
        for (const budget of [Number.NaN, Infinity, -1, 2_147_483_648]) {
          expect(() => ctx.create({ publishRetryBudgetMs: budget })).toThrow(
            'publishRetryBudgetMs must be a number of milliseconds from 0 to 2147483647',
          );
        }
        expect(() => ctx.create({ publishRetryBudgetMs: 2_147_483_647 })).not.toThrow();
      });
    });
  });
}
