import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createSampleMessageV2, createSampleThread } from '@internal/storage-test-utils';
import type { MemoryStorage, RunFence } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresStore } from './index';

const TOXIPROXY_API = 'http://localhost:8475';
const DIRECT_URL = 'postgresql://postgres:postgres@localhost:5437/postgres';
/** Toxiproxy straight to Postgres; the proxy below listens on the container port mapped to 5440. */
const LATENT_DIRECT_URL = 'postgresql://postgres:postgres@localhost:5440/postgres';

/** Latency added to every reply, in ms. Requests are not delayed, so a round trip costs about this much. */
const L = 100;

/** The same proxy as `pipeline-latency.pooler.test.ts` sets up: `L` ms on every reply, straight to Postgres. */
async function latencyProxy(name: string, listen: string) {
  await fetch(`${TOXIPROXY_API}/proxies/${name}`, { method: 'DELETE' }).catch(() => {});
  const proxy = await fetch(`${TOXIPROXY_API}/proxies`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, listen, upstream: 'db:5432', enabled: true }),
  });
  if (!proxy.ok) throw new Error(`toxiproxy create failed: ${proxy.status} ${await proxy.text()}`);
  const toxic = await fetch(`${TOXIPROXY_API}/proxies/${name}/toxics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'latency', attributes: { latency: L, jitter: 0 }, stream: 'downstream' }),
  });
  if (!toxic.ok) throw new Error(`toxiproxy toxic failed: ${toxic.status} ${await toxic.text()}`);
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

/**
 * A memory write, timed on a slow link. `trips` is how many round trips it takes on a pipelined and
 * on a plain connection; `prepare` builds what one call needs, without latency.
 */
type Case = {
  name: string;
  trips: { pipelined: number; plain: number };
  prepare: (setup: MemoryStorage) => Promise<(m: MemoryStorage) => Promise<unknown>>;
};

/** A stored thread and a memory fence raised for a run on it, so the fence is current. */
async function fencedThread(setup: MemoryStorage) {
  const thread = createSampleThread();
  await setup.saveThread({ thread });
  const fence: RunFence = { runId: `run-${randomUUID()}`, ownerId: 'owner', generation: 1 };
  await setup.raiseRunFence(fence);
  return { thread, fence };
}

/** A stored thread whose signal run is `runId`, with one pending signal. */
async function signalRun(setup: MemoryStorage) {
  const thread = createSampleThread();
  await setup.saveThread({ thread });
  const runId = `run-${randomUUID()}`;
  await setup.setSignalRun({ threadId: thread.id, runId });
  await setup.enqueuePendingSignal({
    message: createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId }),
  });
  return { thread, runId };
}

const cases: Case[] = [
  {
    // One read of the thread on the pool before the transaction, as before.
    name: 'saveMessages with a fence',
    trips: { pipelined: 3, plain: 7 },
    prepare: async setup => {
      const { thread, fence } = await fencedThread(setup);
      const messages = [
        createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId }),
        createSampleMessageV2({ threadId: thread.id, resourceId: thread.resourceId }),
      ];
      return m => m.saveMessages({ messages, fence });
    },
  },
  {
    name: 'saveThread with a fence',
    trips: { pipelined: 2, plain: 4 },
    prepare: async setup => {
      const { thread, fence } = await fencedThread(setup);
      return m => m.saveThread({ thread: { ...thread, title: 'renamed' }, fence });
    },
  },
  {
    name: 'updateThreadMetadata with a fence',
    trips: { pipelined: 2, plain: 5 },
    prepare: async setup => {
      const { thread, fence } = await fencedThread(setup);
      return m => m.updateThreadMetadata({ id: thread.id, update: () => ({ step: 1 }), fence });
    },
  },
  {
    name: 'setSignalRun for a new run',
    trips: { pipelined: 2, plain: 5 },
    prepare: async setup => {
      const { thread } = await signalRun(setup);
      return m => m.setSignalRun({ threadId: thread.id, runId: `run-${randomUUID()}` });
    },
  },
  {
    name: 'claimPendingSignals for the signal run',
    trips: { pipelined: 2, plain: 5 },
    prepare: async setup => {
      const { thread, runId } = await signalRun(setup);
      return m => m.claimPendingSignals({ threadId: thread.id, runId, consumedIds: [] });
    },
  },
  {
    name: 'closeSignalRun of the signal run',
    trips: { pipelined: 2, plain: 6 },
    prepare: async setup => {
      const { thread, runId } = await signalRun(setup);
      return m => m.closeSignalRun({ threadId: thread.id, runId, consumedIds: [] });
    },
  },
];

/**
 * How many round trips each memory write in flights takes on a slow link: its duration divided by
 * the latency. Not run in CI (`*.pooler.test.ts`); `domains/memory/pipelined-flights.test.ts` counts
 * the same round trips there from what each connection sends.
 */
describe('memory writes over a link with direct latency', () => {
  const schemaName = `memory_latency_${Date.now()}`;
  const setupStore = new PostgresStore({ id: 'memory-latency-setup', connectionString: DIRECT_URL, schemaName });
  let setup: MemoryStorage;
  const measured: Record<string, { pipelined?: number; plain?: number }> = {};

  beforeAll(async () => {
    await latencyProxy('pg-direct', '0.0.0.0:5433');
    await setupStore.init();
    setup = (await setupStore.getStore('memory'))!;
  });

  afterAll(async () => {
    console.table(measured);
    try {
      await setupStore.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await setupStore.close();
    }
  });

  describe.each([
    { mode: 'pipelined' as const, pipeline: true },
    { mode: 'plain' as const, pipeline: false },
  ])('on a $mode connection', ({ mode, pipeline }) => {
    // One connection, opened before timing, so only the method's round trips are measured.
    const pool = new Pool({ connectionString: LATENT_DIRECT_URL, max: 1, pipeline });
    const store = new PostgresStore({ id: `memory-latency-${mode}`, pool, schemaName, disableInit: true });
    let memory: MemoryStorage;

    beforeAll(async () => {
      await pool.query('SELECT 1');
      memory = (await store.getStore('memory'))!;
    });

    afterAll(async () => {
      await pool.end();
    });

    it.each(cases)('$name', async ({ name, trips, prepare }) => {
      const durations: number[] = [];
      for (let run = 0; run < 5; run++) {
        const call = await prepare(setup);
        const started = performance.now();
        await call(memory);
        durations.push(performance.now() - started);
      }
      const duration = Math.round(median(durations));
      (measured[name] ??= {})[mode] = duration;
      const expected = trips[mode];
      const message = `${mode}: ${duration} ms (runs: ${durations.map(Math.round).join(', ')})`;
      // Load on the machine only adds time, so the plain side needs no upper bound.
      expect(duration, message).toBeGreaterThan((expected - 0.5) * L);
      if (pipeline) expect(duration, message).toBeLessThan((expected + 0.9) * L);
    });
  });
});
