import type { Event, EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { OrchestrationWorker } from '@mastra/core/worker';
import type { OrchestrationWorkerConfig } from '@mastra/core/worker';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { StreamsConfig, StreamsFixture } from './context';
import { collector, createContext, deferred, makeEvent, sleep, waitFor } from './context';
import { hold } from './proxy';

export function defineRedeliveryTests(fixture: StreamsFixture) {
  describe('nack', () => {
    const ctx = createContext(fixture);

    /** Nack every delivery and record when it arrived and which attempt it was. */
    async function nackAll(config: StreamsConfig) {
      const pubsub = ctx.create(config);
      const deliveries: Array<{ at: number; attempt: number }> = [];
      await pubsub.subscribe(
        'topic',
        async (event, _ack, nack) => {
          deliveries.push({ at: performance.now(), attempt: event.deliveryAttempt! });
          await nack?.();
        },
        { group: 'workers' },
      );
      await pubsub.publish('topic', makeEvent());
      return deliveries;
    }

    it.each(['nacks', 'rejects', 'throws'] as const)('redelivers to a handler that %s', async mode => {
      const pubsub = ctx.create({ redeliveryDelayMs: 20 });
      const attempts: number[] = [];
      const cb = ((event: Event, ack: () => Promise<void>, nack: () => Promise<void>) => {
        attempts.push(event.deliveryAttempt!);
        if (event.deliveryAttempt! > 1) return ack();
        if (mode === 'nacks') return nack();
        if (mode === 'rejects') return Promise.reject(new Error('transient'));
        throw new Error('transient');
      }) as EventCallback;
      await pubsub.subscribe('topic', cb, { group: 'workers' });
      await pubsub.publish('topic', makeEvent());

      await waitFor(() => attempts.length >= 2);
      await sleep(300);
      expect(attempts).toEqual([1, 2]);
    });

    it('drops the event after maxDeliveryAttempts, acknowledged, with a warning', async () => {
      const warn = vi.fn();
      const deliveries = await nackAll({ maxDeliveryAttempts: 3, redeliveryDelayMs: 20, logger: { warn } });
      await waitFor(() => deliveries.length >= 3);
      await sleep(500);
      expect(deliveries.map(delivery => delivery.attempt)).toEqual([1, 2, 3]);
      expect(warn.mock.calls.some(([message]) => /max delivery attempts/.test(message))).toBe(true);
      expect(await ctx.pending('topic', 'workers')).toEqual([]);
    });

    it('keeps redelivering past the default cap with Infinity', async () => {
      const deliveries = await nackAll({ maxDeliveryAttempts: Infinity, redeliveryDelayMs: 0 });
      await waitFor(() => deliveries.length >= 8);
    });

    it('reports its cap: 5 by default, the configured value, or Infinity when disabled', () => {
      const warn = vi.fn();
      expect(ctx.create().maxDeliveryAttempts).toBe(5);
      expect(ctx.create({ maxDeliveryAttempts: 8 }).maxDeliveryAttempts).toBe(8);
      expect(ctx.create({ maxDeliveryAttempts: Infinity }).maxDeliveryAttempts).toBe(Infinity);
      expect(ctx.create({ maxDeliveryAttempts: 0, logger: { warn } }).maxDeliveryAttempts).toBe(Infinity);
      expect(warn.mock.calls[0]![0]).toMatch(/maxDeliveryAttempts=0/);
    });

    describe('backoff', () => {
      // #33137: a dependency answering 503 for 150 ms used up every attempt within milliseconds.
      it('outlasts a short outage of something the handler depends on', async () => {
        const pubsub = ctx.create({ maxDeliveryAttempts: 3, redeliveryDelayMs: 100 });
        // The outage starts at the first delivery, so a slow connect can't end it early.
        let outageEndsAt: number | undefined;
        const attempts: number[] = [];
        let handled = false;
        await pubsub.subscribe(
          'topic',
          async (event, ack, nack) => {
            outageEndsAt ??= performance.now() + 150;
            attempts.push(event.deliveryAttempt!);
            if (performance.now() < outageEndsAt) return nack?.();
            handled = true;
            await ack?.();
          },
          { group: 'workers' },
        );
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => handled);
        expect(attempts.length).toBeGreaterThanOrEqual(2);
        expect(attempts).toEqual(attempts.map((_, i) => i + 1));
      });

      // From 1 ms, attempt 7 waits 64 ms; an exponent stopped at 5 would wait 32 ms.
      it.each([
        { redeliveryDelayMs: 50, maxDeliveryAttempts: 4 },
        { redeliveryDelayMs: 1, maxDeliveryAttempts: 8 },
      ])('doubles with each attempt from $redeliveryDelayMs ms', async config => {
        const deliveries = await nackAll(config);
        await waitFor(() => deliveries.length === config.maxDeliveryAttempts);
        for (const [i, previous] of deliveries.slice(0, -1).entries()) {
          expect(deliveries[i + 1]!.at - previous.at).toBeGreaterThanOrEqual(config.redeliveryDelayMs * 2 ** i - 5);
        }
      });

      it('redelivers at once with 0 and rejects a negative delay', async () => {
        const deliveries = await nackAll({ maxDeliveryAttempts: 3, redeliveryDelayMs: 0 });
        await waitFor(() => deliveries.length === 3);
        expect(deliveries[2]!.at - deliveries[0]!.at).toBeLessThan(500);
        expect(() => ctx.create({ redeliveryDelayMs: -1 })).toThrow(/redeliveryDelayMs/);
      });

      it.each(['close', 'unsubscribe'] as const)('is cut short by %s, which still redelivers the event', async how => {
        const first = ctx.create({ redeliveryDelayMs: 60_000 });
        const nacked = deferred();
        // The stopping reader may still read the redelivery, or leave it for the next instance.
        const redelivered: number[] = [];
        const cb: EventCallback = async (event, ack, nack) => {
          if (event.deliveryAttempt === 1) {
            void nack?.();
            return nacked.resolve();
          }
          redelivered.push(event.deliveryAttempt!);
          await ack?.();
        };
        await first.subscribe('topic', cb, { group: 'workers' });
        await first.publish('topic', makeEvent());
        await nacked.promise;

        const startedAt = performance.now();
        if (how === 'unsubscribe') await first.unsubscribe('topic', cb);
        await first.close();
        expect(performance.now() - startedAt).toBeLessThan(2_000);

        const second = ctx.create({ reclaimIdleMs: 200, reclaimIntervalMs: 100 });
        await second.subscribe('topic', cb, { group: 'workers' });
        await waitFor(() => redelivered.length >= 1);
        await sleep(300);
        expect(redelivered).toEqual([2]);
      });

      it('adds no second copy when a sibling handled the entry during the wait', async () => {
        const config = { redeliveryDelayMs: 1_000, reclaimIdleMs: 200, reclaimIntervalMs: 100 };
        const attempts: number[] = [];
        const cb: EventCallback = (event, ack, nack) => {
          attempts.push(event.deliveryAttempt!);
          void (attempts.length === 1 ? nack?.() : ack?.());
        };
        for (const pubsub of [ctx.create(config), ctx.create(config)]) {
          await pubsub.subscribe('topic', cb, { group: 'workers' });
        }
        await ctx.create().publish('topic', makeEvent());
        await waitFor(() => attempts.length === 2);
        await sleep(1_500);
        expect(attempts).toHaveLength(2);
      });
    });
  });

  describe('reclaim', () => {
    const ctx = createContext(fixture);
    const FAST = { reclaimIdleMs: 200, reclaimIntervalMs: 100 };
    const group = 'workers';

    /** Take a delivery and never settle it, like a worker that died mid-step. */
    const abandon =
      (attempts: number[]): EventCallback =>
      event =>
        void attempts.push(event.deliveryAttempt!);

    it('hands an idle entry to a sibling once, and never back to the consumer still holding it', async () => {
      const pubsub = ctx.create(FAST);
      const held: number[] = [];
      await pubsub.subscribe('topic', abandon(held), { group });
      await pubsub.publish('topic', makeEvent());
      await waitFor(() => held.length === 1);

      // Claiming its own entry would reset the idle clock on every pass and starve siblings.
      await sleep(700);
      const [entry] = await ctx.pending('topic', group);
      expect(entry!.idleMs).toBeGreaterThanOrEqual(600);
      expect(entry!.deliveries).toBe(1);

      const sibling = collector();
      await pubsub.subscribe('topic', sibling.cb, { group });
      await waitFor(() => sibling.events.length === 1);
      await sleep(500);
      expect(sibling.events).toHaveLength(1);
      expect(held).toHaveLength(1);
    });

    // Workflow recovery leaves runs to the broker only when this getter says it redelivers.
    it.each([
      { reclaimIntervalMs: 100, redelivers: true },
      { reclaimIntervalMs: 0, redelivers: false },
    ])('redeliversUnacked is $redelivers with reclaimIntervalMs $reclaimIntervalMs', async params => {
      const { reclaimIntervalMs, redelivers } = params;
      const first: number[] = [];
      const second: number[] = [];
      const dead = ctx.create({ ...FAST, reclaimIntervalMs });
      await dead.subscribe('topic', abandon(first), { group });
      await dead.publish('topic', makeEvent());
      await waitFor(() => first.length === 1);

      const sibling = ctx.create({ ...FAST, reclaimIntervalMs });
      await sibling.subscribe('topic', abandon(second), { group });
      if (redelivers) await waitFor(() => second.length === 1);
      else await sleep(1_000);
      expect(sibling.redeliversUnacked).toBe(redelivers);
      expect(second).toHaveLength(redelivers ? 1 : 0);
    });

    // A worker that dies never nacks, so an event that kills every worker would stay at attempt 1 (COR-1611).
    it('counts each takeover as a delivery attempt, and keeps counting when it is then nacked', async () => {
      const attempts: number[] = [];
      await ctx.create(FAST).subscribe('topic', abandon(attempts), { group });
      await ctx.create().publish('topic', makeEvent());
      await waitFor(() => attempts.length === 1);
      await ctx.create(FAST).subscribe('topic', abandon(attempts), { group });
      await waitFor(() => attempts.length === 2);
      await ctx.create({ ...FAST, redeliveryDelayMs: 0 }).subscribe(
        'topic',
        async (event, ack, nack) => {
          attempts.push(event.deliveryAttempt!);
          await (attempts.length === 3 ? nack?.() : ack?.());
        },
        { group },
      );
      await waitFor(() => attempts.length === 4);
      expect(attempts).toEqual([1, 2, 3, 4]);
    });

    it('counts a sibling delivery that lands between listing an entry and claiming it', async () => {
      const attempts: Array<[string, number]> = [];
      const take =
        (name: string): EventCallback =>
        event =>
          void attempts.push([name, event.deliveryAttempt!]);
      await ctx.create(FAST).subscribe('topic', take('A'), { group });
      await ctx.create().publish('topic', makeEvent());
      await waitFor(() => attempts.length === 1);
      await waitFor(async () => (await ctx.pending('topic', group))[0]!.idleMs > 200);

      // B lists the idle entry, then stalls before it can claim.
      const proxy = await ctx.proxy();
      const listing = hold(proxy, ([name]) => name === 'XPENDING', 'reply');
      await ctx.create({ ...FAST, url: proxy.url, requestTimeoutMs: 10_000 }).subscribe('topic', take('B'), { group });
      await listing.reached;
      await ctx.create(FAST).subscribe('topic', take('C'), { group });
      await waitFor(() => attempts.length === 2);
      await sleep(400);
      listing.release();

      await waitFor(() => attempts.length === 3);
      expect(attempts).toEqual([
        ['A', 1],
        ['C', 2],
        ['B', 3],
      ]);
    });

    it('scans past a full page of entries this process is still handling', async () => {
      const IN_FLIGHT = 120;
      const pubsub = ctx.create(FAST);
      let held = 0;
      let ghosts = 0;
      await pubsub.subscribe(
        'topic',
        async (event, ack) => {
          if (event.type !== 'ghost') return void held++;
          await ack?.();
          ghosts++;
        },
        { group },
      );
      for (let i = 0; i < IN_FLIGHT; i++) await pubsub.publish('topic', makeEvent());
      await pubsub.publish('topic', makeEvent({ type: 'ghost' }));
      await waitFor(() => held === IN_FLIGHT && ghosts === 1);

      // FORCE puts the acknowledged entry back, held by a consumer that no longer exists.
      const last = (await ctx.entries('topic')).at(-1)!;
      await ctx.command('XCLAIM', ctx.key('topic'), group, 'ghost-consumer', 0, last.id, 'FORCE');
      await waitFor(() => ghosts === 2);
      expect(held).toBe(IN_FLIGHT);
    });

    // A late XACK used to take the entry from under its new holder, and a late nack made a second copy (COR-1614).
    it.each([
      { action: 'ack', topic: 'workflows' },
      { action: 'nack', topic: 'workflows' },
      { action: 'ack', topic: 'jobs' },
      { action: 'nack', topic: 'jobs' },
    ] as const)('ignores a late $action from a worker that lost the event, on $topic', async ({ action, topic }) => {
      const deliveries: Event[] = [];
      let lateSettle: (() => Promise<void>) | undefined;
      // A must not reclaim the entry back from B.
      const a = ctx.create({ ...FAST, reclaimIdleMs: 60_000, redeliveryDelayMs: 0 });
      await a.subscribe(
        topic,
        (event, ack, nack) => {
          deliveries.push(event);
          lateSettle = action === 'ack' ? ack : nack;
        },
        { group },
      );
      await a.publish(topic, makeEvent());
      await waitFor(() => deliveries.length === 1);
      const b = ctx.create(FAST);
      await b.subscribe(topic, event => void deliveries.push(event), { group });
      await waitFor(() => deliveries.length === 2);
      const holders = async () => (await ctx.pending(topic, group)).map(entry => `${entry.id} ${entry.consumer}`);
      const heldByB = await holders();
      expect(heldByB).toHaveLength(1);

      await lateSettle!();
      await sleep(500);
      expect(deliveries).toHaveLength(2);
      expect(await ctx.length(topic)).toBe(1);
      expect(await holders()).toEqual(heldByB);

      // B stops without settling: the step still reaches another worker.
      await b.close();
      const c = collector();
      await ctx.create(FAST).subscribe(topic, c.cb, { group });
      await waitFor(() => c.events.length === 1);
      expect(c.events[0]).toMatchObject({ id: deliveries[0]!.id, deliveryAttempt: 3 });
      await waitFor(async () => (await holders()).length === 0);
    });

    describe('extend', () => {
      it('keeps the entry from siblings and from inFlightTimeoutMs while it is called', async () => {
        const a = ctx.create({ ...FAST, inFlightTimeoutMs: 300 });
        let deliveries = 0;
        let done = false;
        await a.subscribe(
          'topic',
          async (_event, ack, _nack, extend) => {
            deliveries++;
            const heartbeat = setInterval(() => void extend?.(), 80);
            await sleep(1_200);
            clearInterval(heartbeat);
            await ack?.();
            done = true;
          },
          { group },
        );
        await a.publish('topic', makeEvent());
        await waitFor(() => deliveries === 1);
        const sibling = collector();
        await ctx.create(FAST).subscribe('topic', sibling.cb, { group });

        await waitFor(() => done);
        await sleep(400);
        expect(deliveries).toBe(1);
        expect(sibling.events).toEqual([]);
      });

      it('reports the loss once a sibling holds the entry, and none when it races its own ack', async () => {
        const handles: Array<{ ack: () => Promise<void>; extend: () => Promise<boolean | void> }> = [];
        const cb: EventCallback = (_event, ack, _nack, extend) => void handles.push({ ack: ack!, extend: extend! });
        const a = ctx.create({ ...FAST, reclaimIdleMs: 60_000 });
        await a.subscribe('topic', cb, { group });
        await a.publish('topic', makeEvent());
        await waitFor(() => handles.length === 1);
        expect(await handles[0]!.extend()).toBe(true);

        await ctx.create(FAST).subscribe('topic', cb, { group });
        await waitFor(() => handles.length === 2);
        expect(await handles[0]!.extend()).toBe(false);

        const [, renewed] = await Promise.all([handles[1]!.ack(), handles[1]!.extend()]);
        expect(renewed).not.toBe(false);
      });
    });

    describe('inFlightTimeoutMs', () => {
      // A subscriber without a group has no sibling, so this is its only way out of a hung handler.
      it.each([{ group }, undefined])('nacks a hung handler up to the attempt cap (%o)', async options => {
        const pubsub = ctx.create({ ...FAST, inFlightTimeoutMs: 300, maxDeliveryAttempts: 3 });
        const attempts: number[] = [];
        await pubsub.subscribe('topic', abandon(attempts), options);
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => attempts.length === 3);
        await sleep(800);
        expect(attempts).toEqual([1, 2, 3]);
        expect(await ctx.pending('topic', (await ctx.groups('topic'))[0]!)).toEqual([]);
      });

      it('leaves a handler alone that is slow but settles in time', async () => {
        const pubsub = ctx.create({ ...FAST, inFlightTimeoutMs: 1_500 });
        let deliveries = 0;
        await pubsub.subscribe(
          'topic',
          async (_event, ack) => {
            deliveries++;
            await sleep(600);
            await ack?.();
          },
          { group },
        );
        await pubsub.publish('topic', makeEvent());
        await sleep(2_000);
        expect(deliveries).toBe(1);
      });

      // The claim lands after the timeout decided to nack and before the nack
      // runs, so checking and settling have to be one step on the server.
      it('neither republishes nor acks an entry a sibling claims just before the nack', async () => {
        const proxy = await ctx.proxy();
        let claims = 0;
        proxy.intercept = async ([name]) => {
          if (name !== 'EVAL') return;
          const [entry] = await ctx.pending('topic', group);
          if (!entry) return;
          await ctx.command('XCLAIM', ctx.key('topic'), group, 'sibling', 0, entry.id);
          claims++;
        };
        const attempts: number[] = [];
        const pubsub = ctx.create({
          url: proxy.url,
          inFlightTimeoutMs: 300,
          reclaimIntervalMs: 100,
          reclaimIdleMs: 60_000,
        });
        await pubsub.subscribe('topic', abandon(attempts), { group });
        await pubsub.publish('topic', makeEvent());
        await waitFor(() => attempts.length === 1);
        await sleep(1_000);

        expect(claims).toBe(1);
        expect(attempts).toEqual([1]);
        expect(await ctx.length('topic')).toBe(1);
        expect((await ctx.pending('topic', group)).map(entry => entry.consumer)).toEqual(['sibling']);
      });
    });
  });

  describe('uncappedEventTypes', () => {
    const ctx = createContext(fixture);

    it.each([false, true])(
      'redelivers a workflow terminal event past the cap with its own backoff (localOnly=%s)',
      async localOnly => {
        const pubsub = ctx.create();
        const publish = pubsub.publish.bind(pubsub);
        vi.spyOn(pubsub, 'publish').mockImplementation((topic, event, options) =>
          publish(
            topic,
            event,
            localOnly && topic === 'workflows' && event.type === 'workflow.end' ? { localOnly } : options,
          ),
        );
        const execute = vi.fn(async () => 'done');
        const workflow = createWorkflow({ id: 'terminal', inputSchema: z.string(), outputSchema: z.string() })
          .then(createStep({ id: 'finish', inputSchema: z.string(), outputSchema: z.string(), execute }))
          .commit();
        const deliveries: number[] = [];
        const onWorkflowTerminal = vi.fn<NonNullable<OrchestrationWorkerConfig['onWorkflowTerminal']>>(async () => {
          deliveries.push(performance.now());
          if (deliveries.length <= 7) throw new Error('receipt store unavailable');
        });
        const mastra = new Mastra({
          workflows: { workflow },
          storage: new InMemoryStore(),
          pubsub,
          workers: [new OrchestrationWorker({ onWorkflowTerminal })],
          logger: false,
        });
        ctx.defer(() => mastra.stopWorkers());
        await mastra.startWorkers();
        const run = await mastra.getWorkflow('workflow').createRun();
        const result = run.start({ inputData: 'start' });
        await waitFor(() => deliveries.length === 8);
        for (const [i, previous] of deliveries.slice(0, -1).entries()) {
          expect(deliveries[i + 1]! - previous).toBeGreaterThanOrEqual(Math.min(1_000, 50 * 2 ** i) * 0.75 - 5);
        }
        expect(await result).toMatchObject({ status: 'success', result: 'done' });
        expect(execute).toHaveBeenCalledTimes(1);
        for (const [event] of onWorkflowTerminal.mock.calls) {
          expect(event).toMatchObject({ type: 'workflow.end', runId: run.runId });
        }
      },
    );

    it('applies to a local event published before the subscribe finished', async () => {
      const pubsub = ctx.create({ maxDeliveryAttempts: 1 });
      const attempts: number[] = [];
      const cb: EventCallback = async (event, ack, nack) => {
        attempts.push(event.deliveryAttempt!);
        await (attempts.length === 1 ? nack?.() : ack?.());
      };
      const options = { group: 'workers', uncappedEventTypes: ['workflow.end'] };
      const subscribing = pubsub.subscribe('workflows', cb, options);
      await pubsub.publish('workflows', makeEvent({ type: 'workflow.end' }), { localOnly: true });
      expect(attempts).toEqual([1]);
      await Promise.all([subscribing, pubsub.subscribe('workflows', cb, options)]);
      await waitFor(() => attempts.length === 2);
    });
  });
}
