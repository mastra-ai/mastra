import { performance } from 'node:perf_hooks';
import { runExperiment } from '@mastra/core/datasets';
import { Mastra } from '@mastra/core/mastra';
import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresStore } from './index';

const TOXIPROXY_API = 'http://localhost:8475';
const DIRECT_URL = 'postgresql://postgres:postgres@localhost:5437/postgres';
/** Toxiproxy straight to Postgres; the proxy below listens on the container port mapped to 5440. */
const LATENT_DIRECT_URL = 'postgresql://postgres:postgres@localhost:5440/postgres';

/** Latency added to every reply, in ms: about one laptop → hosted Postgres round trip. */
const L = 80;
const CONCURRENCY = 5;
const RESULT_WRITES = 200;
const RUN_ITEMS = 500;
const BATCH_ITEMS = 50;

/** The same proxy as `memory-latency.pooler.test.ts` sets up: `L` ms on every reply, straight to Postgres. */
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

/** Runs `count` calls of `fn`, at most `limit` at a time. */
async function pooled(count: number, limit: number, fn: (index: number) => Promise<unknown>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < count) await fn(next++);
    }),
  );
}

/**
 * Experiment throughput on a slow link (`L` ms per reply, like the spike's laptop → Neon setup).
 * Not run in CI (`*.pooler.test.ts`). It prints a table: round trips per write, result writes per
 * second at concurrency 5, and items per second for a whole in-process experiment run.
 * `domains/experiments/pipelined-flights.test.ts` counts the same round trips in CI.
 */
describe('experiments over a link with direct latency', () => {
  const schemaName = `experiments_latency_${Date.now()}`;
  const setupStore = new PostgresStore({ id: 'experiments-latency-setup', connectionString: DIRECT_URL, schemaName });
  let setupDatasets: DatasetsStorage;
  let setupExperiments: ExperimentsStorage;
  const measured: Record<string, { pipelined?: string; plain?: string }> = {};
  const record = (name: string, mode: 'pipelined' | 'plain', value: string) => ((measured[name] ??= {})[mode] = value);

  /** A dataset with `count` items and an experiment on it, made without latency. */
  async function experimentWithItems(count: number) {
    const dataset = await setupDatasets.createDataset({ name: `latency-${Date.now()}-${Math.random()}` });
    const items = await setupDatasets.batchInsertItems({
      datasetId: dataset.id,
      items: Array.from({ length: count }, (_, i) => ({ input: { q: `question ${i}` }, groundTruth: `answer ${i}` })),
    });
    const experiment = await setupExperiments.createExperiment({
      datasetId: dataset.id,
      datasetVersion: dataset.version + 1,
      targetType: 'agent',
      targetId: 'stub',
      totalItems: count,
    });
    return { dataset, items, experiment };
  }

  const resultFor = (experimentId: string, itemId: string) => ({
    experimentId,
    itemId,
    itemDatasetVersion: 1,
    input: { q: 'question' },
    output: { text: 'answer' },
    groundTruth: 'answer',
    error: null,
    startedAt: new Date(),
    completedAt: new Date(),
    retryCount: 0,
    traceId: null,
  });

  beforeAll(async () => {
    await latencyProxy('pg-direct', '0.0.0.0:5433');
    await setupStore.init();
    setupDatasets = (await setupStore.getStore('datasets'))!;
    setupExperiments = (await setupStore.getStore('experiments'))!;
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
    {
      mode: 'pipelined' as const,
      pipeline: true,
      targets: { trips: { add: 2, update: 1, batch: 3 }, writes: 25, items: 20 },
    },
    {
      mode: 'plain' as const,
      pipeline: false,
      targets: { trips: { add: 4, update: 1, batch: 7 }, writes: 12, items: 10 },
    },
  ])('on a $mode connection', ({ mode, pipeline, targets }) => {
    // The rig's server-wide 500 ms statement and lock timeouts would cut off writes queued on a lock,
    // so they would count as fast failures instead of slow writes.
    const pool = new Pool({
      connectionString: LATENT_DIRECT_URL,
      max: CONCURRENCY * 2,
      pipeline,
      options: '-c statement_timeout=0 -c lock_timeout=0',
    });
    const store = new PostgresStore({ id: `experiments-latency-${mode}`, pool, schemaName, disableInit: true });
    let datasets: DatasetsStorage;
    let experiments: ExperimentsStorage;

    beforeAll(async () => {
      await Promise.all(Array.from({ length: CONCURRENCY * 2 }, () => pool.query('SELECT 1')));
      datasets = (await store.getStore('datasets'))!;
      experiments = (await store.getStore('experiments'))!;
    });

    afterAll(async () => {
      await pool.end();
    });

    /** Median round trips of one call, from its duration on an otherwise idle pool. */
    async function trips(prepare: () => Promise<() => Promise<unknown>>) {
      const durations: number[] = [];
      for (let run = 0; run < 5; run++) {
        const call = await prepare();
        const started = performance.now();
        await call();
        durations.push(performance.now() - started);
      }
      return median(durations) / L;
    }

    it('round trips per write', async () => {
      const { items, experiment } = await experimentWithItems(5);
      let n = 0;
      const add = await trips(
        async () => () => experiments.addExperimentResult(resultFor(experiment.id, items[n++ % 5]!.id)),
      );
      const update = await trips(
        async () => () => experiments.updateExperiment({ id: experiment.id, succeededCount: n++ }),
      );
      const { dataset } = await experimentWithItems(0);
      const batch = await trips(
        async () => () =>
          datasets.batchInsertItems({
            datasetId: dataset.id,
            items: Array.from({ length: BATCH_ITEMS }, (_, i) => ({ input: { q: `batch ${i}` } })),
          }),
      );
      record('addExperimentResult, round trips', mode, add.toFixed(1));
      record('updateExperiment, round trips', mode, update.toFixed(1));
      record(`batchInsertItems (${BATCH_ITEMS}), round trips`, mode, batch.toFixed(1));
      expect(add).toBeLessThan(targets.trips.add + 0.9);
      expect(update).toBeLessThan(targets.trips.update + 0.9);
      expect(batch).toBeLessThan(targets.trips.batch + 0.9);
    });

    it(`${RESULT_WRITES} result writes at concurrency ${CONCURRENCY}`, { timeout: 600_000 }, async () => {
      const { items, experiment } = await experimentWithItems(RESULT_WRITES);
      const started = performance.now();
      await pooled(RESULT_WRITES, CONCURRENCY, i =>
        experiments.addExperimentResult(resultFor(experiment.id, items[i]!.id)),
      );
      const perSecond = RESULT_WRITES / ((performance.now() - started) / 1000);
      record(`addExperimentResult/s, c=${CONCURRENCY}`, mode, perSecond.toFixed(1));
      expect(perSecond).toBeGreaterThanOrEqual(targets.writes);
    });

    it(
      `an in-process experiment over ${RUN_ITEMS} items at concurrency ${CONCURRENCY}`,
      { timeout: 600_000 },
      async () => {
        const { dataset } = await experimentWithItems(RUN_ITEMS);
        const mastra = new Mastra({ storage: store, logger: false });
        const started = performance.now();
        const summary = await runExperiment(mastra, {
          datasetId: dataset.id,
          maxConcurrency: CONCURRENCY,
          task: ({ input }) => input,
        });
        const perSecond = RUN_ITEMS / ((performance.now() - started) / 1000);
        record(`runner items/s, ${RUN_ITEMS} items, c=${CONCURRENCY}`, mode, perSecond.toFixed(1));
        expect(summary).toMatchObject({ status: 'completed', succeededCount: RUN_ITEMS });
        const { pagination } = await setupExperiments.listExperimentResults({
          experimentId: summary.experimentId,
          pagination: { page: 0, perPage: 0 },
        });
        expect(pagination.total).toBe(RUN_ITEMS);
        expect(perSecond).toBeGreaterThanOrEqual(targets.items);
      },
    );
  });
});
