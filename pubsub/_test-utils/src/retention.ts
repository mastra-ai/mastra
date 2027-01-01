import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Event, EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { StreamsFixture, StreamsPubSub } from './context';
import { collector, createContext, deferred, makeEvent, sleep, storedEvent, waitFor } from './context';
import { hold } from './proxy';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export function defineRetentionTests(fixture: StreamsFixture) {
  // Handled events used to stay until MAXLEN trimmed them: 10,000 large ones filled a server (COR-1614).
  describe('deleteAcknowledgedTopics', () => {
    const ctx = createContext(fixture);
    const numbered = (i: number) => makeEvent({ data: { i } });
    const empty = (topic: string) => waitFor(async () => (await ctx.length(topic)) === 0);

    it('deletes handled events and keeps one still being handled, which a sibling takes over', async () => {
      const holder = ctx.create();
      const handled: number[] = [];
      await holder.subscribe(
        'workflows',
        async (event, ack) => {
          if (event.data.i === 0) return;
          await ack?.();
          handled.push(event.data.i);
        },
        { group: 'workers' },
      );
      for (let i = 0; i < 5; i++) await ctx.create().publish('workflows', numbered(i));
      await waitFor(() => handled.length === 4);
      expect((await ctx.entries('workflows')).map(({ event }) => event.data.i)).toEqual([0]);

      await holder.close();
      const sibling = collector();
      const second = ctx.create({ reclaimIdleMs: 200, reclaimIntervalMs: 100 });
      await second.subscribe('workflows', sibling.cb, { group: 'workers' });
      await waitFor(() => sibling.events.length === 1);
      expect(sibling.events[0]!.data.i).toBe(0);
      await empty('workflows');
    });

    it('keeps an entry until every group has read and acknowledged it', async () => {
      const topic = 'workflows-finish';
      // Exists but has no reader yet.
      await ctx.command('XGROUP', 'CREATE', ctx.key(topic), 'late', '$', 'MKSTREAM');
      const pubsub = ctx.create();
      const release = deferred();
      let slowReceived = false;
      await pubsub.subscribe(
        topic,
        async (_event, ack) => {
          slowReceived = true;
          await release.promise;
          await ack?.();
        },
        { group: 'slow' },
      );
      const acked = (group: string) => {
        const done = deferred();
        const cb: EventCallback = async (_event, ack) => {
          await ack?.();
          done.resolve();
        };
        return pubsub.subscribe(topic, cb, { group }).then(() => done.promise);
      };
      await pubsub.publish(topic, makeEvent());
      await waitFor(() => slowReceived);
      await acked('early');
      expect(await ctx.length(topic)).toBe(1);
      await acked('late');
      expect(await ctx.length(topic)).toBe(1);
      release.resolve();
      await empty(topic);
    });

    // Each process reads `workflows-finish` through its own group and drops it when it stops waiting.
    it('deletes what only a stopped subscriber still held, and keeps what others have yet to read', async () => {
      const topic = 'workflows-finish';
      const [staying, leaving] = [ctx.create(), ctx.create()];
      const received = collector();
      await staying.subscribe(topic, received.cb);
      let held = false;
      const holds: EventCallback = () => void (held = true);
      await leaving.subscribe(topic, holds);
      await staying.publish(topic, numbered(0));
      await waitFor(() => held && received.events.length === 1);
      expect(await ctx.length(topic)).toBe(1);

      await ctx.command('XGROUP', 'CREATE', ctx.key(topic), 'behind', '$');
      await ctx.append(topic, storedEvent({ data: { i: 1 } }));
      await waitFor(() => received.events.length === 2);
      await leaving.unsubscribe(topic, holds);
      await waitFor(async () => (await ctx.length(topic)) === 1);
      expect((await ctx.entries(topic)).map(({ event }) => event.data.i)).toEqual([1]);
    });

    // With no group left the entry is kept for one created later.
    it('keeps an entry its last subscriber acknowledges only after unsubscribing', async () => {
      const pubsub = ctx.create();
      let lateAck: (() => Promise<void>) | undefined;
      const holds: EventCallback = (_event, ack) => void (lateAck = ack);
      await pubsub.subscribe('workflows-finish', holds);
      await pubsub.publish('workflows-finish', makeEvent());
      await waitFor(() => lateAck !== undefined);
      await pubsub.unsubscribe('workflows-finish', holds);
      await lateAck!();
      expect(await ctx.length('workflows-finish')).toBe(1);
    });

    it('compares stream ids by number when deciding whether a group has read an entry', async () => {
      // As text "5-10" sorts before "5-9".
      await ctx.append('workflows', storedEvent(), '5-9');
      await ctx.append('workflows', storedEvent(), '5-10');
      await ctx.command('XGROUP', 'CREATE', ctx.key('workflows'), 'behind', '5-9');
      const received = collector();
      await ctx.create().subscribe('workflows', received.cb, { group: 'workers' });
      await waitFor(async () => received.events.length === 2 && (await ctx.length('workflows')) === 1);
      expect((await ctx.entries('workflows')).map(({ id }) => id)).toEqual(['5-10']);
    });

    it.each(['nack', 'timeout'] as const)('leaves one entry for an event redelivered by %s', async mode => {
      const pubsub = ctx.create({
        redeliveryDelayMs: 0,
        // The gated retry times out again and again, so no cap.
        ...(mode === 'timeout' && { inFlightTimeoutMs: 200, reclaimIntervalMs: 50, maxDeliveryAttempts: Infinity }),
      });
      const release = deferred();
      let retried = false;
      await pubsub.subscribe(
        'workflows',
        async (event, ack, nack) => {
          if (event.deliveryAttempt === 1) return mode === 'nack' ? nack?.() : undefined;
          retried = true;
          await release.promise;
          await ack?.();
        },
        { group: 'workers' },
      );
      await pubsub.publish('workflows', makeEvent({ data: { marker: 'redelivered' } }));
      await waitFor(async () => retried && (await ctx.length('workflows')) === 1);
      const [live] = await ctx.entries('workflows');
      expect(live!.event.deliveryAttempt).toBeGreaterThan(1);
      expect(live!.event.data.marker).toBe('redelivered');
      release.resolve();
      await empty('workflows');
    });

    it('deletes an event dropped at the cap, and a malformed entry', async () => {
      const pubsub = ctx.create({ maxDeliveryAttempts: 1 });
      let deliveries = 0;
      await pubsub.subscribe(
        'workflows',
        async (_event, _ack, nack) => {
          deliveries++;
          await nack?.();
        },
        { group: 'workers' },
      );
      await pubsub.publish('workflows', makeEvent());
      await ctx.append('workflows', 'not json');
      await waitFor(async () => deliveries === 1 && (await ctx.length('workflows')) === 0);
    });

    it('keeps handled entries on every topic that is not listed', async () => {
      const pubsub = ctx.create({ deleteAcknowledgedTopics: ['jobs'] });
      for (const topic of ['jobs', 'workflows']) {
        const received = collector();
        await pubsub.subscribe(topic, received.cb, { group: 'workers' });
        for (let i = 0; i < 3; i++) await pubsub.publish(topic, makeEvent());
        await waitFor(() => received.events.length === 3);
      }
      await empty('jobs');
      expect(await ctx.length('workflows')).toBe(3);
    });

    it('leaves the queue topics empty once evented workflow runs have finished', async () => {
      const schema = z.object({ value: z.number() });
      const step = (id: string, next: (value: number) => number) =>
        createStep({
          id,
          inputSchema: schema,
          outputSchema: schema,
          execute: async ({ inputData }) => ({ value: next(inputData.value) }),
        });
      const workflow = createWorkflow({ id: `run-${randomUUID()}`, inputSchema: schema, outputSchema: schema })
        .then(step('double', value => value * 2))
        .then(step('increment', value => value + 1))
        .commit();
      const mastra = new Mastra({
        workflows: { workflow },
        storage: new InMemoryStore(),
        pubsub: ctx.create(),
        logger: false,
      });
      ctx.defer(() => mastra.stopWorkers());
      await mastra.startWorkers();
      for (let value = 0; value < 3; value++) {
        const run = await mastra.getWorkflow('workflow').createRun();
        const result = await run.start({ inputData: { value } });
        expect(result).toMatchObject({ status: 'success', result: { value: value * 2 + 1 } });
      }
      await empty('workflows');
      await empty('workflows-finish');
    });
  });

  // The server trims `MAXLEN ~` in whole nodes of up to 100 entries, so each case goes well past one.
  describe('maxStreamLength', () => {
    const ctx = createContext(fixture);
    const numbered = (i: number) => makeEvent({ data: { i } });
    const LATER = 149;

    it.each(['nack', 'timeout'] as const)('bounds a stream an event is redelivered to by %s', async mode => {
      const pubsub = ctx.create({
        maxStreamLength: 10,
        maxDeliveryAttempts: Infinity,
        redeliveryDelayMs: 0,
        ...(mode === 'timeout' && { inFlightTimeoutMs: 1, reclaimIntervalMs: 5 }),
      });
      let deliveries = 0;
      const cb: EventCallback = (_event, _ack, nack) => {
        deliveries++;
        if (mode === 'nack') void nack?.();
      };
      await pubsub.subscribe('topic', cb, { group: 'workers' });
      await pubsub.publish('topic', makeEvent());
      await waitFor(() => deliveries >= 350, 50_000);
      expect(await ctx.length('topic')).toBeLessThan(350);
    });

    it('bounds a stream whose replayed entries a late subscriber nacks', async () => {
      const seeded = 300;
      const pubsub = ctx.create({ maxStreamLength: 10 });
      const first = collector();
      await pubsub.subscribe('topic', first.cb);
      for (let i = 0; i < seeded; i++) await ctx.append('topic', storedEvent());
      await waitFor(() => first.events.length >= seeded, 30_000);
      let republished = 0;
      await pubsub.subscribe('topic', async (event, ack, nack) => {
        if ((event.deliveryAttempt ?? 1) > 1) return ack?.();
        await nack?.();
        republished++;
      });
      await waitFor(() => republished >= seeded, 30_000);
      expect(await ctx.length('topic')).toBeLessThan(seeded);
    });

    // Reclaiming a trimmed entry returns nothing, so the run stayed `running` forever (COR-1614).
    it.each([
      ['published', 'mastra-orchestration'],
      ['nacked', 'mastra-orchestration'],
      // A caller's group, although its name starts like a private one's.
      ['published', '__fanout-jobs'],
    ])('keeps an event still being handled while %s later ones pass the cap (group %s)', async (mode, group) => {
      const holder = ctx.create({ maxStreamLength: 5, redeliveryDelayMs: 0 });
      const release = deferred();
      let held: Event | undefined;
      let waiting = 0;
      let handled = 0;
      await holder.subscribe(
        'workflows',
        async (event, ack, nack) => {
          if (event.data.i === 0) return void (held = event);
          if (mode === 'nacked' && event.deliveryAttempt === 1) return nack?.();
          waiting++;
          await release.promise;
          await ack?.();
          handled++;
        },
        { group },
      );
      for (let i = 0; i <= LATER; i++) await holder.publish('workflows', numbered(i));
      await waitFor(() => held !== undefined && waiting === LATER, 30_000);
      release.resolve();
      await waitFor(() => handled === LATER, 30_000);
      expect((await ctx.entries('workflows')).map(({ event }) => event.id)).toEqual([held!.id]);

      await holder.close();
      const sibling = collector();
      const second = ctx.create({ reclaimIdleMs: 200, reclaimIntervalMs: 100 });
      await second.subscribe('workflows', sibling.cb, { group });
      await waitFor(() => sibling.events.length === 1);
      expect(sibling.events[0]!.id).toBe(held!.id);
    });

    it('refuses a group named like the private group of a subscription without one', async () => {
      await expect(
        ctx.create().subscribe('workflows', () => {}, { group: '__fanout-123e4567-e89b-42d3-a456-426614174000' }),
      ).rejects.toThrow(/reserved/);
    });

    it('keeps a backlog no worker has read yet, and warns once', async () => {
      await ctx.command('XGROUP', 'CREATE', ctx.key('workflows'), 'workers', '$', 'MKSTREAM');
      const warn = vi.fn();
      const publisher = ctx.create({ maxStreamLength: 5, logger: { warn } });
      for (let i = 0; i < LATER; i++) await publisher.publish('workflows', numbered(i));
      expect(await ctx.length('workflows')).toBe(LATER);
      expect(warn.mock.calls.filter(([message]) => message.includes('not trimmed'))).toHaveLength(1);

      const received = collector();
      await ctx.create({ maxStreamLength: 5 }).subscribe('workflows', received.cb, { group: 'workers' });
      await waitFor(() => new Set(received.events.map(event => event.data.i)).size === LATER, 30_000);
      await waitFor(async () => (await ctx.length('workflows')) === 0);
    });

    it('bounds workflows-finish although the group a crashed process left never reads again', async () => {
      const topic = 'workflows-finish';
      await ctx.command('XGROUP', 'CREATE', ctx.key(topic), `__fanout-${randomUUID()}`, '$', 'MKSTREAM');
      const warn = vi.fn();
      const pubsub = ctx.create({ maxStreamLength: 5, logger: { warn } });
      const received = collector();
      await pubsub.subscribe(topic, received.cb);
      for (let i = 1; i <= 350; i++) {
        await pubsub.publish(topic, numbered(i));
        // Only a named group keeps unread entries. Beyond the newest 5, a slow reader may miss some.
        if (i % 5 === 0) await waitFor(() => received.events.length === i, 30_000);
      }
      expect(await ctx.length(topic)).toBeLessThanOrEqual(5 + 100);
      expect(warn.mock.calls.filter(([message]) => message.includes('not trimmed'))).toEqual([]);
    });
  });

  describe('trimTopic', () => {
    const ctx = createContext(fixture);
    const types = async () => (await ctx.entries('topic')).map(({ event }) => event.data.type);

    it("deletes one run's entries, keeping outcomes when asked, but not answered suspensions", async () => {
      const pubsub = ctx.create();
      for (const data of [
        { type: 'stream-part' },
        { type: 'run-registered' },
        { type: 'run-completed', status: 'suspended' },
        { type: 'run-completed', status: 'success' },
        { type: 'run-failed', error: 'failed' },
        { type: 'run-aborted' },
      ]) {
        await pubsub.publish('topic', makeEvent({ runId: 'a', data }));
      }
      await pubsub.publish('topic', makeEvent({ runId: 'b', data: { type: 'other' } }));

      await pubsub.trimTopic('topic', { runId: 'a', retainTerminalEvents: true });
      expect(await types()).toEqual(['run-registered', 'run-completed', 'run-failed', 'run-aborted', 'other']);
      await pubsub.trimTopic('topic', { runId: 'a' });
      expect(await types()).toEqual(['other']);
      await expect(pubsub.trimTopic('never-published', { runId: 'a' })).resolves.toBeUndefined();
    });

    it('deletes only unpinned entries up to producedBefore, across pages', async () => {
      const pubsub = ctx.create();
      const publish = (type: string, producedAt: number, pinned = false) =>
        pubsub.publish('topic', makeEvent({ runId: 'a', data: { type, producedAt, pinned } }));
      for (let i = 0; i < 1_100; i++) await publish('old', 10);
      await publish('later', 11);
      await publish('pinned', 10, true);
      await pubsub.trimTopic('topic', { runId: 'a', producedBefore: 10 });
      expect(await types()).toEqual(['later', 'pinned']);
    });

    it('keeps entries published after it started', async () => {
      const proxy = await ctx.proxy();
      const pubsub = ctx.create({ url: proxy.url, requestTimeoutMs: 10_000 });
      await pubsub.publish('topic', makeEvent({ data: { type: 'saved' } }));
      const scan = hold(proxy, ([name]) => name === 'XRANGE');
      const trimming = pubsub.trimTopic('topic', { runId: 'run-1' });
      await scan.reached;
      await ctx.create().publish('topic', makeEvent({ data: { type: 'in-flight' } }));
      scan.release();
      await trimming;
      expect(await types()).toEqual(['in-flight']);
    });
  });

  describe('clearTopic', () => {
    const ctx = createContext(fixture);
    const cleared = async (topic: string) => (await ctx.command('EXISTS', ctx.key(topic))) === 0;

    it('deletes the stream, and does nothing for a topic without one', async () => {
      const pubsub = ctx.create();
      await pubsub.publish('topic', makeEvent());
      await pubsub.clearTopic('topic');
      expect(await cleared('topic')).toBe(true);
      await expect(pubsub.clearTopic('never-published')).resolves.toBeUndefined();
    });

    it('lets attached subscribers continue with the next event, also ones that started from latest', async () => {
      const pubsub = ctx.create();
      const [first, second, latest] = [collector(), collector(), collector()];
      await pubsub.publish('topic', makeEvent({ type: 'e0' }));
      await pubsub.subscribe('topic', first.cb);
      await pubsub.subscribe('topic', second.cb);
      await ctx.create().subscribe('topic', latest.cb, { startFrom: 'latest' });
      await pubsub.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => first.events.length === 2 && second.events.length === 2 && latest.events.length === 1);

      await pubsub.clearTopic('topic');
      await sleep(500);
      await pubsub.publish('topic', makeEvent({ type: 'e2' }));
      await waitFor(() => [first, second, latest].every(sub => sub.types().includes('e2')));
      expect(first.types()).toEqual(['e0', 'e1', 'e2']);
      expect(second.types()).toEqual(['e0', 'e1', 'e2']);
      expect(latest.types()).toEqual(['e1', 'e2']);
    });

    it('keeps the position of a latest subscriber when the next event follows at once', async () => {
      const pubsub = ctx.create();
      const received = collector();
      await pubsub.publish('topic', makeEvent({ type: 'e0' }));
      await pubsub.subscribe('topic', received.cb, { startFrom: 'latest' });
      await pubsub.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => received.events.length === 1);
      await pubsub.clearTopic('topic');
      await pubsub.publish('topic', makeEvent({ type: 'e2' }));
      await waitFor(() => received.events.length === 2);
      expect(received.types()).toEqual(['e1', 'e2']);
    });

    // Ids are the server's clock in milliseconds, so the first event of the new
    // stream can get the id of the last event delivered from the old one.
    it('delivers an event whose id repeats the last one delivered before the stream was deleted', async () => {
      const received = collector();
      await ctx.create().subscribe('topic', received.cb, { startFrom: 'latest' });
      await ctx.create().publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => received.events.length === 1);
      const [last] = await ctx.entries('topic');
      // Another process deletes the stream, and the reader recreates its group.
      await ctx.create().clearTopic('topic');
      await waitFor(async () => (await ctx.groups('topic')).length === 1);
      await ctx.append('topic', storedEvent({ type: 'e2' }), last!.id);
      await waitFor(() => received.events.length === 2);
      expect(received.types()).toEqual(['e1', 'e2']);
    });

    // The second subscriber joins the reader of the first and skips what came before it.
    it.each([
      { startFrom: 'latest' as const, seen: [] },
      { startFrom: 'earliest' as const, seen: ['e1'] },
    ])('delivers that event also to a subscriber that joined later from $startFrom', async ({ startFrom, seen }) => {
      const pubsub = ctx.create();
      const [first, second] = [collector(), collector()];
      await pubsub.subscribe('topic', first.cb);
      await pubsub.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => first.events.length === 1);
      await pubsub.subscribe('topic', second.cb, { startFrom });
      await waitFor(() => second.events.length === seen.length);
      const [last] = await ctx.entries('topic');
      await ctx.create().clearTopic('topic');
      await waitFor(async () => (await ctx.groups('topic')).length === 1);
      await ctx.append('topic', storedEvent({ type: 'e2' }), last!.id);
      await waitFor(() => first.events.length === 2);
      await sleep(200);
      expect(first.types()).toEqual(['e1', 'e2']);
      expect(second.types()).toEqual([...seen, 'e2']);
    });

    // Twice, because a position lost in the first recovery shows in the second.
    it('repeats no event when only the group was deleted', async () => {
      const pubsub = ctx.create();
      const [first, second] = [collector(), collector()];
      await pubsub.subscribe('topic', first.cb);
      await pubsub.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => first.events.length === 1);
      await pubsub.subscribe('topic', second.cb, { startFrom: 'latest' });
      const [group] = await ctx.groups('topic');
      for (let i = 0; i < 2; i++) {
        await ctx.command('XGROUP', 'DESTROY', ctx.key('topic'), group!);
        await waitFor(async () => (await ctx.groups('topic')).length === 1);
        await sleep(200);
      }
      await pubsub.publish('topic', makeEvent({ type: 'e2' }));
      await waitFor(() => [first, second].every(sub => sub.types().includes('e2')));
      expect(first.types()).toEqual(['e1', 'e2']);
      expect(second.types()).toEqual(['e2']);
    });

    it('leaves no stream behind when the last subscriber leaves at the same time', async () => {
      const pubsub = ctx.create({ blockMs: 30_000 });
      const received = collector();
      await pubsub.subscribe('topic', received.cb);
      await sleep(200);
      await Promise.all([pubsub.unsubscribe('topic', received.cb), pubsub.clearTopic('topic')]);
      await sleep(300);
      expect(await cleared('topic')).toBe(true);
    });

    // Callers don't await it, so a failure has to show up in the log.
    it('resolves and warns when the server is unreachable', async () => {
      const proxy = await ctx.proxy();
      await proxy.stop();
      const warn = vi.fn();
      const pubsub = ctx.create({ url: proxy.url, connectTimeoutMs: 500, logger: { warn } });
      await expect(pubsub.clearTopic('topic')).resolves.toBeUndefined();
      expect(warn.mock.calls.some(([message]) => message.includes('clearTopic failed'))).toBe(true);
    });
  });

  // A topic nobody clears has no other limit on how long it stays.
  describe('streamIdleTtlMs', () => {
    const ctx = createContext(fixture);
    const agentTopics = ['agent.stream.run', 'agent.control.run', 'agent.control.run.ack', 'agent.thread-stream.t'];

    async function expectTtl(topic: string, above: number, atMost: number) {
      const ttl = await ctx.ttl(topic);
      expect(ttl, topic).toBeGreaterThan(above);
      expect(ttl, topic).toBeLessThanOrEqual(atMost);
    }

    // No polling: the write and its expiry are one transaction.
    it('is 7 days by default, a day for run topics and an hour for thread streams', async () => {
      const pubsub = ctx.create();
      for (const topic of [...agentTopics, 'published']) await pubsub.publish(topic, makeEvent());
      await pubsub.subscribe('subscribed', collector().cb);
      // Subscribing stamps the expiry too, and must not promote a run topic to the default.
      await pubsub.subscribe(agentTopics[0]!, collector().cb);

      for (const topic of agentTopics.slice(0, 3)) await expectTtl(topic, HOUR, DAY);
      await expectTtl(agentTopics[3]!, 0, HOUR);
      await expectTtl('published', 7 * DAY - 60_000, 7 * DAY);
      await expectTtl('subscribed', 7 * DAY - 60_000, 7 * DAY);
    });

    it('caps every topic with a shorter value, and disables expiry with 0', async () => {
      const topics = ['published', agentTopics[0]!];
      const pubsub = ctx.create({ streamIdleTtlMs: 60_000 });
      for (const topic of topics) await pubsub.publish(topic, makeEvent());
      for (const topic of topics) await expectTtl(topic, 0, 60_000);

      const persistent = ctx.create({ streamIdleTtlMs: 0, keyPrefix: ctx.key('persistent') });
      for (const topic of topics) await persistent.publish(topic, makeEvent());
      await persistent.subscribe('subscribed', collector().cb);
      for (const topic of [...topics, 'subscribed']) expect(await ctx.ttl(`persistent:${topic}`)).toBe(-1);
    });

    it('keeps delivering to a live subscriber after its idle stream expired', async () => {
      const pubsub = ctx.create({ streamIdleTtlMs: 300 });
      const received = collector();
      await pubsub.subscribe('topic', received.cb);
      await pubsub.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => received.events.length === 1);
      // The read loop recreates the stream right after it expires, so look for the entry.
      await waitFor(async () => (await ctx.length('topic')) === 0);
      await pubsub.publish('topic', makeEvent({ type: 'e2' }));
      await waitFor(() => received.events.length === 2);
      expect(received.types()).toEqual(['e1', 'e2']);
    });

    it('is refreshed by a second subscriber of the group and by a nack', async () => {
      const config = { streamIdleTtlMs: 60_000, redeliveryDelayMs: 0 };
      const [first, second] = [ctx.create(config), ctx.create(config)];
      const attempts: number[] = [];
      const cb: EventCallback = async (event, ack, nack) => {
        attempts.push(event.deliveryAttempt!);
        if (event.deliveryAttempt! > 1) return ack?.();
        await ctx.command('PEXPIRE', ctx.key('topic'), 1_000);
        await nack?.();
      };
      await first.subscribe('topic', cb, { group: 'workers' });
      await ctx.command('PEXPIRE', ctx.key('topic'), 1_000);
      // Its XGROUP CREATE fails with BUSYGROUP inside the transaction, which still sets the expiry.
      await second.subscribe('topic', cb, { group: 'workers' });
      expect(await ctx.ttl('topic')).toBeGreaterThan(5_000);

      await first.publish('topic', makeEvent());
      await waitFor(() => attempts.length === 2);
      await waitFor(async () => (await ctx.ttl('topic')) > 5_000);
    });

    it('is set again when subscribers of one group race to recreate a deleted stream', async () => {
      const log = vi.fn();
      const config = { streamIdleTtlMs: 60_000, logger: { debug: log, warn: log } };
      const received = collector();
      const [first, second] = [ctx.create(config), ctx.create(config)];
      await first.subscribe('topic', received.cb, { group: 'workers' });
      await second.subscribe('topic', received.cb, { group: 'workers' });
      await first.publish('topic', makeEvent({ type: 'e1' }));
      await waitFor(() => received.events.length === 1);

      await first.clearTopic('topic');
      await waitFor(async () => (await ctx.ttl('topic')) > 0);
      await first.publish('topic', makeEvent({ type: 'e2' }));
      await waitFor(() => received.types().includes('e2'));
      expect(log.mock.calls.filter(([message]) => message.includes('re-create failed'))).toEqual([]);
    });

    it('rejects a value the server would refuse', () => {
      for (const ttl of [-1, Number.NaN, Infinity, 1000.5]) {
        expect(() => ctx.create({ streamIdleTtlMs: ttl })).toThrow(
          'streamIdleTtlMs must be a non-negative integer (milliseconds)',
        );
      }
    });
  });

  // Consumer groups and leases are live data, and any evicting policy deletes them under memory pressure.
  describe('maxmemory-policy warning', () => {
    const containers: string[] = [];
    const urls: Record<string, string> = {};

    const freePort = () =>
      new Promise<number>(resolve => {
        const server = createServer().listen(0, () => {
          const { port } = server.address() as AddressInfo;
          server.close(() => resolve(port));
        });
      });

    /** Docker's port proxy can accept a connection and close it before the server is up. */
    const answersPing = (port: number) =>
      new Promise<boolean>(resolve => {
        const socket = connect(port, 'localhost', () => socket.write('PING\r\n'));
        socket.setTimeout(1_000, () => socket.destroy());
        socket.on('error', () => {});
        socket.on('close', () => resolve(false));
        socket.once('data', data => {
          resolve(data.toString().startsWith('+PONG'));
          socket.destroy();
        });
      });

    beforeAll(async () => {
      const { image, binary } = fixture.server;
      for (const policy of ['volatile-lru', 'noeviction']) {
        const port = await freePort();
        const run = ['run', '-d', '--rm', '-p', `127.0.0.1:${port}:6379`, image, binary];
        const args = [...run, '--maxmemory', '64mb', '--maxmemory-policy', policy];
        containers.push(execFileSync('docker', args, { encoding: 'utf8' }).trim());
        await waitFor(() => answersPing(port), 20_000);
        urls[policy] = `${new URL(fixture.url).protocol}//localhost:${port}`;
      }
    }, 60_000);
    afterAll(() => {
      if (containers.length) execFileSync('docker', ['rm', '-f', ...containers]);
    });

    async function warnings(calls: () => unknown[][], pubsub: StreamsPubSub) {
      await pubsub.publish('topic', makeEvent());
      await pubsub.subscribe('topic', collector().cb);
      // The check runs right after the first connect.
      await sleep(300);
      await pubsub.close();
      return calls()
        .map(([message]) => String(message))
        .filter(message => message.includes('maxmemory-policy'));
    }

    it('is logged once when the server can evict keys, on the console without a logger', async () => {
      const warn = vi.fn();
      const logged = await warnings(
        () => warn.mock.calls,
        fixture.create({ url: urls['volatile-lru'], blockMs: 50, logger: { warn } }),
      );
      expect(logged).toEqual([expect.stringMatching(/"volatile-lru".*noeviction/s)]);

      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const printed = await warnings(
          () => consoleWarn.mock.calls,
          fixture.create({ url: urls['volatile-lru'], blockMs: 50 }),
        );
        expect(printed).toHaveLength(1);
      } finally {
        consoleWarn.mockRestore();
      }
    });

    it('is not logged under noeviction', async () => {
      const warn = vi.fn();
      const pubsub = fixture.create({ url: urls.noeviction, blockMs: 50, logger: { warn } });
      expect(await warnings(() => warn.mock.calls, pubsub)).toEqual([]);
    });
  });
}
