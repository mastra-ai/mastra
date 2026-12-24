import { randomUUID } from 'node:crypto';
import type { Event, EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows/evented';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createClient } from './client';
import type { ValkeyClientType } from './client';
import type { ValkeyStreamsPubSubConfig } from './index';
import { ValkeyStreamsPubSub } from './index';

/**
 * The evented workflow engine publishes large events to `workflows` and
 * `workflows-finish`. Each is read once, but acknowledged entries used to stay
 * until MAXLEN trimmed them, so a busy `workflows` stream held 10,000 read
 * events (6.3 GB) and filled the server (COR-1614). These pin that a settled
 * entry is deleted once no consumer group still needs it, and that every other
 * topic keeps its entries for late subscribers.
 */

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

const event = (data: Record<string, unknown> = {}): Omit<Event, 'id' | 'createdAt'> => ({
  type: 'test',
  runId: 'run-1',
  data,
});

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

let inspector: ValkeyClientType;
const cleanups: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  inspector = createClient({ url: VALKEY_URL });
  await inspector.connect();
});
afterAll(async () => {
  await inspector.quit();
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

function makePubSub(keyPrefix: string, extra: Partial<ValkeyStreamsPubSubConfig> = {}): ValkeyStreamsPubSub {
  const pubsub = new ValkeyStreamsPubSub({ url: VALKEY_URL, keyPrefix, blockMs: 50, ...extra });
  cleanups.push(() => pubsub.close());
  return pubsub;
}

async function length(key: string): Promise<number> {
  return Number(await inspector.command(['XLEN', key]));
}

async function liveEvents(key: string): Promise<Event[]> {
  const entries = await inspector.xRange(key, '-', '+');
  return entries.map(entry => JSON.parse(entry.message.event!) as Event);
}

describe('acknowledged entries on the workflow queue topics', () => {
  it('deletes handled events while keeping one still being handled, which a sibling takes over after its holder stops', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows`;
    const group = 'mastra-orchestration';
    const holder = makePubSub(prefix);
    const handled: number[] = [];
    await holder.subscribe(
      'workflows',
      async (ev, ack) => {
        // The first event's handler never finishes, like a worker that died mid-step.
        if (ev.data.i === 0) return;
        handled.push(ev.data.i as number);
        await ack?.();
      },
      { group },
    );

    const publisher = makePubSub(prefix);
    for (let i = 0; i < 5; i++) await publisher.publish('workflows', event({ i }));
    await waitFor(async () => handled.length === 4);

    await waitFor(async () => (await length(key)) === 1);
    expect((await liveEvents(key)).map(ev => ev.data.i)).toEqual([0]);

    await holder.close();
    let takenOver: Event | undefined;
    const sibling = makePubSub(prefix, { reclaimIdleMs: 200, reclaimIntervalMs: 100 });
    await sibling.subscribe(
      'workflows',
      async (ev, ack) => {
        takenOver = ev;
        await ack?.();
      },
      { group },
    );
    await waitFor(async () => takenOver !== undefined);
    expect(takenOver!.data.i).toBe(0);
    await waitFor(async () => (await length(key)) === 0);
  });

  it('keeps an entry another consumer group has not read yet, until that group acknowledges it', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows-finish`;
    // A second group that exists but has no reader yet.
    await inspector.xGroupCreate(key, 'late', '$', { MKSTREAM: true });

    const pubsub = makePubSub(prefix);
    let earlyAcked = false;
    await pubsub.subscribe(
      'workflows-finish',
      async (_ev, ack) => {
        await ack?.();
        earlyAcked = true;
      },
      { group: 'early' },
    );
    await pubsub.publish('workflows-finish', event());
    // The ack resolves after the delete decision ran.
    await waitFor(async () => earlyAcked);
    expect(await length(key)).toBe(1);

    let lateAcked = false;
    await pubsub.subscribe(
      'workflows-finish',
      async (_ev, ack) => {
        await ack?.();
        lateAcked = true;
      },
      { group: 'late' },
    );
    await waitFor(async () => lateAcked);
    await waitFor(async () => (await length(key)) === 0);
  });

  it('keeps an entry another consumer group is still handling, until that group acknowledges it', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows-finish`;
    const pubsub = makePubSub(prefix);

    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let slowReceived = false;
    await pubsub.subscribe(
      'workflows-finish',
      async (_ev, ack) => {
        slowReceived = true;
        await gate;
        await ack?.();
      },
      { group: 'slow' },
    );
    await pubsub.publish('workflows-finish', event());
    await waitFor(async () => slowReceived);

    // A group created after the publish starts from the beginning of the stream.
    let fastAcked = false;
    await pubsub.subscribe(
      'workflows-finish',
      async (_ev, ack) => {
        await ack?.();
        fastAcked = true;
      },
      { group: 'fast' },
    );
    await waitFor(async () => fastAcked);
    expect(await length(key)).toBe(1);

    release();
    await waitFor(async () => (await length(key)) === 0);
  });

  // Each process reads `workflows-finish` through its own group, and drops it when it stops waiting.
  it('deletes an entry only a stopped subscriber was still holding, and keeps what the others have yet to read', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows-finish`;
    const staying = makePubSub(prefix);
    const leaving = makePubSub(prefix);
    const acked: unknown[] = [];
    await staying.subscribe('workflows-finish', async (ev, ack) => {
      await ack?.();
      acked.push(ev.data.i);
    });
    let held = false;
    // Never settles, like a waiter that goes away mid-delivery.
    const holds: EventCallback = async () => void (held = true);
    await leaving.subscribe('workflows-finish', holds);

    await staying.publish('workflows-finish', event({ i: 0 }));
    await waitFor(async () => held && acked.length === 1);
    expect(await length(key)).toBe(1);

    // A third group that has read nothing yet still needs what comes next.
    await inspector.xGroupCreate(key, 'behind', '$');
    await inspector.xAdd(key, '*', {
      event: JSON.stringify({ ...event({ i: 1 }), id: randomUUID(), createdAt: new Date() }),
    });
    await waitFor(async () => acked.length === 2);

    await leaving.unsubscribe('workflows-finish', holds);
    await waitFor(async () => (await length(key)) === 1);
    expect((await liveEvents(key)).map(ev => ev.data.i)).toEqual([1]);
  });

  // With no group left an entry is kept for a group created later, so an ack that arrives after
  // its own group is gone must not delete it.
  it('keeps an entry whose last subscriber acknowledges it only after unsubscribing', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows-finish`;
    const pubsub = makePubSub(prefix);
    let lateAck: (() => Promise<void>) | undefined;
    const holds: EventCallback = async (_ev, ack) => void (lateAck = ack);
    await pubsub.subscribe('workflows-finish', holds);
    await pubsub.publish('workflows-finish', event());
    await waitFor(async () => lateAck !== undefined);

    await pubsub.unsubscribe('workflows-finish', holds);
    await lateAck!();
    expect(await length(key)).toBe(1);
  });

  it('compares stream ids by number, not as text, when deciding whether a group has read an entry', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows`;
    const payload = (i: number) =>
      JSON.stringify({ id: randomUUID(), type: 'test', runId: 'run-1', data: { i }, createdAt: new Date() });
    // As text "5-10" sorts before "5-9".
    await inspector.xAdd(key, '5-9', { event: payload(9) });
    await inspector.xAdd(key, '5-10', { event: payload(10) });
    await inspector.xGroupCreate(key, 'behind', '5-9');

    const pubsub = makePubSub(prefix);
    let acked = 0;
    await pubsub.subscribe(
      'workflows',
      async (_ev, ack) => {
        await ack?.();
        acked++;
      },
      { group: 'g' },
    );
    await waitFor(async () => acked === 2);
    await waitFor(async () => (await length(key)) === 1);
    expect((await inspector.xRange(key, '-', '+')).map(entry => entry.id)).toEqual(['5-10']);
  });

  it.each(['nack', 'timeout'] as const)(
    'leaves one live entry for an event redelivered via %s, not two',
    async mode => {
      const prefix = `del-ack-${randomUUID()}`;
      const key = `${prefix}:workflows`;
      const pubsub = makePubSub(
        prefix, // The gated retry keeps timing out, so no cap: a dropped event would leave no entry to look at.
        mode === 'timeout' ? { inFlightTimeoutMs: 200, reclaimIntervalMs: 50, maxDeliveryAttempts: 1_000_000 } : {},
      );
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      let retried = false;
      const cb: EventCallback = async (ev, ack, nack) => {
        if ((ev.deliveryAttempt ?? 1) === 1) {
          // Timeout mode: never settle, so the reclaim loop nacks on the handler's behalf.
          if (mode === 'nack') await nack?.();
          return;
        }
        retried = true;
        await gate;
        await ack?.();
      };
      await pubsub.subscribe('workflows', cb, { group: 'g' });
      await pubsub.publish('workflows', event({ marker: 'redelivered' }));

      await waitFor(async () => retried);
      await waitFor(async () => (await length(key)) === 1);
      // In timeout mode the gated retry can time out in turn, which replaces it with the next attempt.
      const [live] = await liveEvents(key);
      expect(live!.deliveryAttempt).toBeGreaterThan(1);
      expect(live!.data.marker).toBe('redelivered');

      release();
      await waitFor(async () => (await length(key)) === 0);
    },
  );

  it('deletes an event dropped after its last delivery attempt, and a malformed entry', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const key = `${prefix}:workflows`;
    const pubsub = makePubSub(prefix, { maxDeliveryAttempts: 1 });
    let deliveries = 0;
    await pubsub.subscribe(
      'workflows',
      async (_ev, _ack, nack) => {
        deliveries++;
        await nack?.();
      },
      { group: 'g' },
    );
    await pubsub.publish('workflows', event());
    await inspector.xAdd(key, '*', { event: 'not json' });
    await waitFor(async () => deliveries === 1);
    await waitFor(async () => (await length(key)) === 0);
  });

  it('keeps acknowledged entries on topics outside deleteAcknowledgedTopics', async () => {
    const prefix = `del-ack-${randomUUID()}`;
    const pubsub = makePubSub(prefix, { deleteAcknowledgedTopics: ['jobs'] });
    const acked = { jobs: 0, workflows: 0, other: 0 };
    for (const topic of Object.keys(acked) as Array<keyof typeof acked>) {
      await pubsub.subscribe(
        topic,
        async (_ev, ack) => {
          await ack?.();
          acked[topic]++;
        },
        { group: 'g' },
      );
      for (let i = 0; i < 3; i++) await pubsub.publish(topic, event({ i }));
    }
    await waitFor(async () => acked.jobs === 3 && acked.workflows === 3 && acked.other === 3);

    await waitFor(async () => (await length(`${prefix}:jobs`)) === 0);
    expect(await length(`${prefix}:workflows`)).toBe(3);
    expect(await length(`${prefix}:other`)).toBe(3);
  });

  it('leaves the workflow queue topics empty once an evented workflow run has finished', async () => {
    const id = `del-ack-run-${randomUUID()}`;
    const workflow = createWorkflow({
      id,
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
    })
      .then(
        createStep({
          id: 'double',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ inputData }) => ({ value: inputData.value * 2 }),
        }),
      )
      .then(
        createStep({
          id: 'increment',
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ inputData }) => ({ value: inputData.value + 1 }),
        }),
      )
      .commit();
    const pubsub = makePubSub(id);
    const mastra = new Mastra({ workflows: { workflow }, storage: new InMemoryStore(), pubsub, logger: false });
    cleanups.push(() => mastra.stopWorkers());
    await mastra.startWorkers();

    for (let i = 0; i < 3; i++) {
      const run = await mastra.getWorkflow('workflow').createRun();
      const result = await run.start({ inputData: { value: i } });
      expect(result).toMatchObject({ status: 'success', result: { value: i * 2 + 1 } });
    }

    await waitFor(async () => (await length(`${id}:workflows`)) === 0);
    await waitFor(async () => (await length(`${id}:workflows-finish`)) === 0);
  });
});
