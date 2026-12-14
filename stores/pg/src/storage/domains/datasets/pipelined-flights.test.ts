import type { DatasetsStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStore } from '../..';
import { connectionString, recordSent, roundTrips } from '../../test-utils';

/** What a statement is, by its SQL. */
function kindOf(sql: string): string {
  if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(sql)) return sql.split(/\s/)[0]!;
  if (/^SELECT[\s\S]*\bFOR UPDATE$/.test(sql)) return 'lock';
  if (/^SELECT[\s\S]*"externalId" = ANY/.test(sql)) return 'history';
  if (/^SELECT\b/.test(sql)) return 'read';
  if (/^INSERT INTO \S+"mastra_dataset_items"/.test(sql)) return 'insert items';
  if (/^INSERT INTO \S+"mastra_dataset_versions"/.test(sql)) return 'insert version';
  return sql.split(/\s/)[0]!.toLowerCase();
}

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
])('dataset batch inserts on a $mode pool', ({ mode, pipeline }) => {
  const schemaName = `dataset_flights_${mode}_${Date.now()}`;
  const pool = new Pool({ connectionString, pipeline });
  const failing: { next?: RegExp } = {};
  const sent = recordSent(pool, failing);
  const store = new PostgresStore({ id: `dataset-flights-${mode}`, pool, schemaName });
  let datasets: DatasetsStorage;

  const expectedKinds = (perTrip: string[][]) => (pipeline ? perTrip : perTrip.flat().map(kind => [kind]));

  /** Runs `write`; returns the statements sent before its transaction and the transaction's round trips. */
  const tripsOf = async (write: () => Promise<unknown>) => {
    sent.length = 0;
    const error = await write().then(
      () => undefined,
      (e: unknown) => e,
    );
    const begin = sent.findLastIndex(statement => statement.sql.startsWith('BEGIN'));
    return {
      before: sent.slice(0, begin).map(statement => kindOf(statement.sql)),
      trips: roundTrips(sent).map(trip => trip.map(kindOf)),
      error,
    };
  };

  const items = (count: number, externalIds = false) =>
    Array.from({ length: count }, (_, index) => ({
      input: { q: `question ${index}` },
      groundTruth: { a: `answer ${index}` },
      ...(externalIds && { externalId: `ext-${index}` }),
    }));

  beforeAll(async () => {
    await store.init();
    datasets = (await store.getStore('datasets'))!;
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

  it('inserts a batch with [BEGIN, lock] then [version bump, items, version row, COMMIT] when pipelined', async () => {
    const dataset = await datasets.createDataset({ name: `batch-${mode}` });

    const { before, trips, error } = await tripsOf(() =>
      datasets.batchInsertItems({ datasetId: dataset.id, items: items(50) }),
    );

    expect(error).toBeUndefined();
    expect(before).toEqual(['read']);
    expect(trips).toEqual(
      expectedKinds([
        ['BEGIN', 'lock'],
        ['update', 'insert items', 'insert version', 'COMMIT'],
      ]),
    );
    const listed = await datasets.listItems({ datasetId: dataset.id, pagination: { page: 0, perPage: false } });
    expect(listed.items).toHaveLength(50);
  });

  it('sends the external-id history read with the lock when pipelined', async () => {
    const dataset = await datasets.createDataset({ name: `batch-ext-${mode}` });

    const { trips, error } = await tripsOf(() =>
      datasets.batchInsertItems({ datasetId: dataset.id, items: items(3, true) }),
    );

    expect(error).toBeUndefined();
    expect(trips).toEqual(
      expectedKinds([
        ['BEGIN', 'lock', 'history'],
        ['update', 'insert items', 'insert version', 'COMMIT'],
      ]),
    );
  });

  it('throws the failing insert error, not 25P02, and leaves no items and no version bump', async () => {
    const dataset = await datasets.createDataset({ name: `batch-fail-${mode}` });
    failing.next = /^INSERT INTO \S+"mastra_dataset_items"/;

    const { error } = await tripsOf(() => datasets.batchInsertItems({ datasetId: dataset.id, items: items(5) }));

    expect(codesOf(error)).toContain('22012');
    expect(codesOf(error)).not.toContain('25P02');
    const after = await datasets.getDatasetById({ id: dataset.id });
    expect(after?.version).toBe(dataset.version);
    const listed = await datasets.listItems({ datasetId: dataset.id, pagination: { page: 0, perPage: false } });
    expect(listed.items).toEqual([]);
  });
});
