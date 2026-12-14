import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStore } from '../..';
import { connectionString, recordSent, roundTrips } from '../../test-utils';

/** What a statement is, by its SQL. Result writes read the item's purge marker in a `WITH purged` CTE. */
function kindOf(sql: string): string {
  if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)) return sql.split(/\s/)[0]!;
  if (/^SELECT[\s\S]*\bFOR (UPDATE|SHARE)( OF \w+)?$/.test(sql)) return 'lock';
  if (/^SELECT pg_advisory_xact_lock\b/.test(sql)) return 'key lock';
  if (/^SELECT\b/.test(sql)) return 'read';
  if (/^WITH purged\b[\s\S]*\bINSERT INTO\b/.test(sql)) return 'insert';
  if (/^WITH purged\b[\s\S]*\bUPDATE\b/.test(sql)) return 'update';
  return sql.split(/\s/)[0]!.toLowerCase();
}

const kinds = (trips: string[][]) => trips.map(trip => trip.map(kindOf));

/** Every `code` along an error's cause chain. */
function codesOf(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (let e = error as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.code !== undefined) codes.push(e.code);
  }
  return codes;
}

describe.each([
  { mode: 'pipelined', pipeline: true },
  { mode: 'plain', pipeline: false },
])('experiment writes on a $mode pool', ({ mode, pipeline }) => {
  const schemaName = `experiment_flights_${mode}_${Date.now()}`;
  const pool = new Pool({ connectionString, pipeline });
  const failing: { next?: RegExp } = {};
  const sent = recordSent(pool, failing);
  const store = new PostgresStore({ id: `experiment-flights-${mode}`, pool, schemaName });
  const resultsTable = `"${schemaName}".mastra_experiment_results`;
  let datasets: DatasetsStorage;
  let experiments: ExperimentsStorage;

  /** The statement kinds of each round trip on a pipelined pool; on a plain one every statement is its own. */
  const expectedKinds = (perTrip: string[][]) => (pipeline ? perTrip : perTrip.flat().map(kind => [kind]));

  const tripsOf = async (write: () => Promise<unknown>) => {
    sent.length = 0;
    const error = await write().then(
      () => undefined,
      (e: unknown) => e,
    );
    return { trips: kinds(roundTrips(sent)), error };
  };

  const setup = async () => {
    const dataset = await datasets.createDataset({ name: `flights-${Date.now()}` });
    const item = await datasets.addItem({ datasetId: dataset.id, input: { q: 'hi' } });
    const experiment = await experiments.createExperiment({
      datasetId: dataset.id,
      datasetVersion: item.datasetVersion,
      targetType: 'agent',
      targetId: 'agent-1',
      totalItems: 1,
    });
    const result = {
      experimentId: experiment.id,
      itemId: item.id,
      itemDatasetVersion: item.datasetVersion,
      input: { q: 'hi' },
      output: { a: 'hello' },
      groundTruth: null,
      startedAt: new Date(),
      completedAt: new Date(),
      retryCount: 0,
      attempt: 0,
    };
    return { dataset, item, experiment, result };
  };

  beforeAll(async () => {
    await store.init();
    datasets = (await store.getStore('datasets'))!;
    experiments = (await store.getStore('experiments'))!;
  });

  beforeEach(() => {
    failing.next = undefined;
  });

  afterAll(async () => {
    try {
      await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await store.close();
      await pool.end();
    }
  });

  it('adds a result in two round trips when pipelined: [BEGIN, lock] then [insert, COMMIT]', async () => {
    const { result } = await setup();

    const { trips, error } = await tripsOf(() => experiments.addExperimentResult(result));

    expect(error).toBeUndefined();
    expect(trips).toEqual(
      expectedKinds([
        ['BEGIN', 'lock'],
        ['insert', 'COMMIT'],
      ]),
    );
  });

  it('upserts a new result in two round trips when pipelined', async () => {
    const { result } = await setup();

    const { trips, error } = await tripsOf(() => experiments.upsertExperimentResult(result));

    expect(error).toBeUndefined();
    expect(trips).toEqual(
      expectedKinds([
        ['BEGIN', 'lock', 'key lock', 'lock'],
        ['insert', 'COMMIT'],
      ]),
    );
  });

  it('upserts over an existing result in two round trips when pipelined, keeping its id', async () => {
    const { result } = await setup();
    const first = await experiments.upsertExperimentResult(result);

    let second: { id: string } | undefined;
    const { trips, error } = await tripsOf(async () => {
      second = await experiments.upsertExperimentResult({ ...result, output: { a: 'again' } });
    });

    expect(error).toBeUndefined();
    expect(second?.id).toBe(first.id);
    expect(trips).toEqual(
      expectedKinds([
        ['BEGIN', 'lock', 'key lock', 'lock'],
        ['update', 'COMMIT'],
      ]),
    );
  });

  it('updates an experiment with one statement', async () => {
    const { experiment } = await setup();

    sent.length = 0;
    const updated = await experiments.updateExperiment({ id: experiment.id, succeededCount: 3, failedCount: 1 });

    expect(sent.map(statement => kindOf(statement.sql))).toEqual(['update']);
    expect(updated).toMatchObject({ id: experiment.id, succeededCount: 3, failedCount: 1 });
  });

  it('throws the error of a failing insert, not 25P02, and writes nothing', async () => {
    const { result } = await setup();
    failing.next = /^WITH purged\b[\s\S]*\bINSERT INTO\b/;

    const { error } = await tripsOf(() => experiments.addExperimentResult(result));

    expect(codesOf(error)).toContain('22012');
    expect(codesOf(error)).not.toContain('25P02');
    const rows = await store.db.manyOrNone(`SELECT "id" FROM ${resultsTable} WHERE "experimentId" = $1`, [
      result.experimentId,
    ]);
    expect(rows).toEqual([]);
  });
});
