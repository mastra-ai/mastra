import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../..';
import { connectionString } from '../../test-utils';

/**
 * Purge and result writes coordinate on the dataset row: result writes lock it `FOR SHARE`, purge
 * `FOR UPDATE`. Invariant: once `purgeItem` commits, no result row of that item, in any experiment
 * of its dataset, holds user content — whether the row was written before, during or after the purge.
 * Upserts of one result also take a lock on its natural key, so concurrent upserts converge on one row.
 *
 * Each case pauses one transaction at a chosen row write, with the dataset lock it took still held:
 * a test-only trigger waits on an advisory lock this file's own connection holds, for the rows a
 * `test_gates` row names. Releasing the advisory lock lets the paused transaction finish.
 */
describe.each([
  { mode: 'pipelined', pipeline: true },
  { mode: 'plain', pipeline: false },
])('concurrent result writes on a $mode pool', ({ mode, pipeline }) => {
  const schemaName = `experiment_write_race_${mode}_${Date.now()}`;
  const schema = `"${schemaName}"`;
  const pool = new Pool({ connectionString, pipeline, application_name: schemaName });
  const store = new PostgresStore({ id: `experiment-purge-race-${mode}`, pool, schemaName });
  const holder = new Client({ connectionString });
  const held: string[] = [];
  let datasets: DatasetsStorage;
  let experiments: ExperimentsStorage;

  const gateKey = (table: string, id: string) => `${table}:${id}`;

  /** Pauses the next writes to `table` rows keyed `id` until {@link release}. */
  const hold = async (table: 'mastra_experiment_results' | 'mastra_dataset_items', id: string) => {
    await store.db.none(`INSERT INTO ${schema}.test_gates (tbl, id) VALUES ($1, $2)`, [table, id]);
    await holder.query('SELECT pg_advisory_lock(hashtext($1))', [gateKey(table, id)]);
    held.push(gateKey(table, id));
  };

  const release = async () => {
    for (const key of held.splice(0)) await holder.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
  };

  /** Backends of this schema's statements waiting on `kind` locks: `advisory` (a gate) or row locks. */
  const waiting = async (kind: 'advisory' | 'row', table: string) => {
    const { rows } = await holder.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND (wait_event = 'advisory') = $1 AND query LIKE $2`,
      [kind === 'advisory', `%${schema}."${table}"%`],
    );
    return rows[0]!.count;
  };

  /** This file's store connections waiting on any lock: a gate, an upsert's key lock or a row. */
  const lockWaiters = async () => {
    const { rows } = await holder.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [schemaName],
    );
    return rows[0]!.count;
  };

  const eventually = async (check: () => Promise<boolean>, what: string) => {
    const deadline = Date.now() + 5_000;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  /** Resolves `'done'` when `promise` settles within `ms`, `'blocked'` otherwise. */
  const within = (promise: Promise<unknown>, ms: number) =>
    Promise.race([
      promise.then(
        () => 'done' as const,
        () => 'done' as const,
      ),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), ms)),
    ]);

  const setup = async () => {
    const dataset = await datasets.createDataset({ name: `purge-race-${Date.now()}` });
    const item = await datasets.addItem({ datasetId: dataset.id, input: { patient: 'Alice' } });
    const other = await datasets.addItem({ datasetId: dataset.id, input: { patient: 'Bob' } });
    const experiment = await experiments.createExperiment({
      datasetId: dataset.id,
      datasetVersion: other.datasetVersion,
      targetType: 'agent',
      targetId: 'agent-1',
      totalItems: 2,
    });
    const resultFor = (itemId: string) => ({
      experimentId: experiment.id,
      itemId,
      itemDatasetVersion: other.datasetVersion,
      input: { patient: 'secret input' },
      output: { diagnosis: 'secret output' },
      groundTruth: { expected: 'secret ground truth' },
      metadata: { note: 'secret metadata' },
      error: { message: 'secret error' },
      startedAt: new Date(),
      completedAt: new Date(),
      retryCount: 0,
      attempt: 0,
    });
    return { dataset, item, other, experiment, resultFor };
  };

  const resultsOf = async (experimentId: string, itemId: string) => {
    const { results } = await experiments.listExperimentResults({
      experimentId,
      pagination: { page: 0, perPage: false },
    });
    return results.filter(result => result.itemId === itemId);
  };

  const expectScrubbed = async (experimentId: string, itemId: string) => {
    const rows = await resultsOf(experimentId, itemId);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row).toMatchObject({ input: null, output: null, groundTruth: null, error: null });
      expect(row.metadata).toMatchObject({ __purged: true });
    }
  };

  beforeAll(async () => {
    await holder.connect();
    await store.init();
    datasets = (await store.getStore('datasets'))!;
    experiments = (await store.getStore('experiments'))!;
    await store.db.none(`
      CREATE TABLE ${schema}.test_gates (tbl text NOT NULL, id text NOT NULL);
      CREATE FUNCTION ${schema}.test_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        key text := to_jsonb(NEW) ->> TG_ARGV[0];
      BEGIN
        IF EXISTS (SELECT 1 FROM ${schema}.test_gates WHERE tbl = TG_TABLE_NAME AND id = key) THEN
          PERFORM pg_advisory_xact_lock(hashtext(TG_TABLE_NAME || ':' || key));
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_gate BEFORE INSERT OR UPDATE ON ${schema}."mastra_experiment_results"
        FOR EACH ROW EXECUTE FUNCTION ${schema}.test_gate('itemId');
      CREATE TRIGGER test_gate BEFORE UPDATE ON ${schema}."mastra_dataset_items"
        FOR EACH ROW EXECUTE FUNCTION ${schema}.test_gate('id');
    `);
  });

  afterEach(async () => {
    await release();
    await store.db.none(`DELETE FROM ${schema}.test_gates`);
  });

  afterAll(async () => {
    try {
      await store.db.none(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await holder.end();
      await store.close();
      await pool.end();
    }
  });

  it('(a) lets result writes on one dataset run while another is in flight', async () => {
    const { item, other, resultFor } = await setup();
    await hold('mastra_experiment_results', item.id);

    const first = experiments.addExperimentResult(resultFor(item.id));
    await eventually(
      async () => (await waiting('advisory', 'mastra_experiment_results')) > 0,
      'the first write pauses',
    );

    const second = experiments.addExperimentResult(resultFor(other.id));
    const outcome = await within(second, 3_000);

    await release();
    await Promise.allSettled([first, second]);
    expect(outcome).toBe('done');
    await expect(first).resolves.toMatchObject({ itemId: item.id });
    await expect(second).resolves.toMatchObject({ itemId: other.id });
  });

  it('(b) makes a purge wait for an in-flight result write, then scrubs it', async () => {
    const { dataset, item, experiment, resultFor } = await setup();
    await hold('mastra_experiment_results', item.id);

    const write = experiments.addExperimentResult(resultFor(item.id));
    await eventually(async () => (await waiting('advisory', 'mastra_experiment_results')) > 0, 'the write pauses');

    const purge = datasets.purgeItem({ id: item.id, datasetId: dataset.id });
    await eventually(async () => (await waiting('row', 'mastra_datasets')) > 0, 'the purge waits for the write');

    await release();
    await write;
    await purge;
    await expectScrubbed(experiment.id, item.id);
  });

  it.each([
    ['addExperimentResult', (input: any) => experiments.addExperimentResult(input)],
    ['upsertExperimentResult', (input: any) => experiments.upsertExperimentResult(input)],
  ] as const)('(c/d) makes %s wait for an in-flight purge, then stores it scrubbed', async (_name, writeResult) => {
    const { dataset, item, experiment, resultFor } = await setup();
    await hold('mastra_dataset_items', item.id);

    const purge = datasets.purgeItem({ id: item.id, datasetId: dataset.id });
    await eventually(async () => (await waiting('advisory', 'mastra_dataset_items')) > 0, 'the purge pauses');

    const write = writeResult(resultFor(item.id));
    await eventually(async () => (await waiting('row', 'mastra_datasets')) > 0, 'the write waits for the purge');

    await release();
    await purge;
    await write;
    await expectScrubbed(experiment.id, item.id);
  });

  /**
   * Starts two upserts of one result: the first pauses at its row write while holding its locks,
   * the second starts once the first is paused. Resolves both once the first is released.
   */
  const raceUpserts = async (itemId: string, resultFor: (itemId: string) => Record<string, any>) => {
    await hold('mastra_experiment_results', itemId);
    const first = experiments.upsertExperimentResult({ ...resultFor(itemId), output: { writer: 'first' } } as any);
    await eventually(async () => (await lockWaiters()) === 1, 'the first upsert pauses');
    const second = experiments.upsertExperimentResult({ ...resultFor(itemId), output: { writer: 'second' } } as any);
    await eventually(async () => (await lockWaiters()) === 2, 'the second upsert waits');
    await release();
    return Promise.all([first, second]);
  };

  it('(e) makes concurrent first upserts of one result converge on one row', async () => {
    const { item, experiment, resultFor } = await setup();

    const [first, second] = await raceUpserts(item.id, resultFor);

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toEqual(first.createdAt);
    const rows = await resultsOf(experiment.id, item.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, output: { writer: 'second' } });
  });

  it('(f) makes concurrent upserts over a legacy NULL-attempt row update it, keeping its id and comment', async () => {
    const { item, experiment, resultFor } = await setup();
    const legacy = await experiments.addExperimentResult(resultFor(item.id));
    await store.db.none(
      `UPDATE ${schema}."mastra_experiment_results" SET "attempt" = NULL, "comment" = 'reviewer note' WHERE "id" = $1`,
      [legacy.id],
    );

    await raceUpserts(item.id, resultFor);

    const rows = await resultsOf(experiment.id, item.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: legacy.id, comment: 'reviewer note', output: { writer: 'second' } });
    expect(rows[0]!.createdAt).toEqual(legacy.createdAt);
  });

  it('(g) makes concurrent first upserts of a purged item converge on one scrubbed row', async () => {
    const { dataset, item, experiment, resultFor } = await setup();
    await datasets.purgeItem({ id: item.id, datasetId: dataset.id });

    await raceUpserts(item.id, resultFor);

    expect(await resultsOf(experiment.id, item.id)).toHaveLength(1);
    await expectScrubbed(experiment.id, item.id);
  });
});
