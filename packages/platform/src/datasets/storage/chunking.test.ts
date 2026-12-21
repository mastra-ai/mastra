// How large writes and reads are split, and what a failed chunk leaves behind.
import { DatasetItemIdentityConflictError } from '@mastra/core/storage';
import type { DatasetItemPayload } from '@mastra/core/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BACKINGS, startBacked } from './__tests__/setup';
import type { Backed } from './__tests__/setup';
import type { Fault } from './__tests__/standin';
import { PlatformDatasetsStorageBatchError, PlatformDatasetsStorageError } from './index';

const items = (count: number, prefix = 'item'): DatasetItemPayload[] =>
  Array.from({ length: count }, (_, i) => ({ input: `${prefix} ${i}` }));
const withExternalIds = (list: DatasetItemPayload[]) => list.map((item, i) => ({ ...item, externalId: `ext-${i}` }));

describe.each(BACKINGS)('chunked batchInsertItems and batchDeleteItems (%s)', name => {
  let backed: Backed;
  let client: Backed['client'];
  beforeAll(async () => {
    backed = await startBacked(name);
    client = options => backed.client({ retry: { attemptTimeoutMs: 300 }, ...options });
  });
  afterAll(() => backed.close());
  beforeEach(async () => {
    await backed.clear();
    await backed.datasets.createDataset({ id: 'ds', name: 'ds' });
  });

  const inserts = () =>
    backed.standin.requests
      .filter(r => r.op === 'datasets.batchInsertItems')
      .map(r => (JSON.parse(r.body) as { args: [{ items: unknown[] }] }).args[0].items.length);
  const deletes = () =>
    backed.standin.requests
      .filter(r => r.op === 'datasets.batchDeleteItems')
      .map(r => (JSON.parse(r.body) as { args: [{ itemIds: unknown[] }] }).args[0].itemIds.length);
  const version = async () => (await backed.datasets.getDatasetById({ id: 'ds' }))!.version;
  const stored = async () =>
    (await backed.datasets.listItems({ datasetId: 'ds', pagination: { page: 0, perPage: false } })).items;
  const partial = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected a rejection');
      },
      (error: unknown) => error as PlatformDatasetsStorageBatchError,
    );

  it('sends 1,250 items as 500 / 500 / 250, one dataset version each, in input order', async () => {
    const input = items(1250);
    const result = await client().datasets.batchInsertItems({ datasetId: 'ds', items: input });

    expect(inserts()).toEqual([500, 500, 250]);
    expect(result.map(item => item.input)).toEqual(input.map(item => item.input));
    expect(result.map(item => item.datasetVersion)).toEqual([
      ...Array<number>(500).fill(1),
      ...Array<number>(500).fill(2),
      ...Array<number>(250).fill(3),
    ]);
    const versions = await backed.datasets.listDatasetVersions({
      datasetId: 'ds',
      pagination: { page: 0, perPage: false },
    });
    expect(versions.versions.map(v => v.version).sort()).toEqual([1, 2, 3]);
    // A version from the middle of an import holds only the chunks before it.
    expect(await backed.datasets.getItemsByVersion({ datasetId: 'ds', version: 1 })).toHaveLength(500);
    expect(await stored()).toHaveLength(1250);
  });

  it('sends a call within both caps as one request and one version', async () => {
    await client().datasets.batchInsertItems({ datasetId: 'ds', items: items(500) });
    expect(inserts()).toEqual([500]);
    expect(backed.standin.requests.map(r => r.op)).toEqual(['datasets.batchInsertItems']);
    expect(await version()).toBe(1);
  });

  it('caps chunks by encoded size, and sends an item over the cap alone', async () => {
    const maxBytes = 64 * 1024;
    const big = (kib: number) => ({ input: 'x'.repeat(kib * 1024) });
    const input = [big(20), big(20), big(20), big(100), big(1), items(1)[0]!, big(30), big(30)];
    const result = await client({ chunk: { maxBytes } }).datasets.batchInsertItems({ datasetId: 'ds', items: input });

    expect(inserts()).toEqual([3, 1, 4]);
    const bodies = backed.standin.requests.filter(r => r.op === 'datasets.batchInsertItems');
    for (const [i, request] of bodies.entries()) {
      if (i !== 1) expect(Buffer.byteLength(request.body)).toBeLessThan(maxBytes + 1024);
    }
    expect(result[3]!.input).toBe(input[3]!.input);
    expect(await stored()).toHaveLength(input.length);
  });

  it('throws the original conflict, with its global index, when the first chunk fails', async () => {
    await backed.datasets.batchInsertItems({ datasetId: 'ds', items: [{ externalId: 'taken', input: 'first' }] });
    backed.standin.reset();
    const input = items(1250);
    input[100] = { externalId: 'taken', input: 'different' };

    const error = await client()
      .datasets.batchInsertItems({ datasetId: 'ds', items: input })
      .catch(e => e);
    expect(error).toBeInstanceOf(DatasetItemIdentityConflictError);
    expect(error.conflicts).toEqual([expect.objectContaining({ index: 100, externalId: 'taken' })]);
    expect(inserts()).toEqual([500]);
    expect(await version()).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  const failSecondChunk = (fault: Fault) => {
    backed.standin.fault = (op, attempt) => (op === 'datasets.batchInsertItems' && attempt === 2 ? fault : undefined);
  };

  it('reports how many items were saved when a later chunk certainly fails', async () => {
    await backed.datasets.batchInsertItems({ datasetId: 'ds', items: [{ externalId: 'taken', input: 'first' }] });
    backed.standin.reset();
    const input = items(1250);
    input[700] = { externalId: 'taken', input: 'different' };

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_BATCH_PARTIAL',
      savedItems: 500,
      totalItems: 1250,
      // The first chunk is saved and the items have no externalId: repeating the whole call duplicates it.
      retrySafe: false,
    });
    expect(error.cause).toBeInstanceOf(DatasetItemIdentityConflictError);
    expect((error.cause as DatasetItemIdentityConflictError).conflicts[0]!.index).toBe(700);
    expect(inserts()).toEqual([500, 500]);
    expect(await stored()).toHaveLength(501);
    expect(error.message).toContain('Saved the first 500 of 1,250 items. The rest may or may not be saved:');
    expect(error.message).toContain('Re-running this import is safe only if every item has an `externalId`.');
  });

  // Answers that don't say whether the second chunk ran. Without externalIds it's sent once, and only the
  // first chunk is reported saved, whatever the store holds once the Platform is done.
  it.each<[string, Fault, boolean]>([
    ['a timeout after the chunk ran', { runThenHang: 600 }, true],
    ['a timeout before the chunk ran, which then commits', { hangThenRun: 600 }, true],
    ["a 200 that isn't JSON", { runThen: { status: 200, text: '<html>ok</html>' } }, true],
    ['a 200 without `result`', { runThen: { status: 200, body: {} } }, true],
    ['a 200 with `result: null`', { runThen: { status: 200, body: { result: null } } }, true],
    [
      'a 200 with one `null` per item sent',
      { runThen: { status: 200, body: { result: Array(500).fill(null) } } },
      true,
    ],
    ['a 200 with fewer items than were sent', { runThen: { status: 200, body: { result: [] } } }, true],
    [
      'a generic internal error',
      { runThen: { status: 500, body: { name: 'InternalError', id: 'DATASETS_STORAGE_INTERNAL', detail: 'x' } } },
      true,
    ],
    ['a 502 page before the chunk ran', { respond: { status: 502, text: 'Bad Gateway' } }, false],
  ])('reports only confirmed chunks after %s', async (_label, fault, ran) => {
    failSecondChunk(fault);
    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: items(1250) }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({ savedItems: 500, totalItems: 1250, retrySafe: false });
    expect(error.cause).toBeInstanceOf(PlatformDatasetsStorageError);
    expect(error.cause).toMatchObject({ retrySafe: false, attempts: 1 });
    expect(error.message).toContain('may have been applied');
    expect(inserts()).toEqual([500, 500]);
    await backed.standin.idle();
    expect(await stored()).toHaveLength(ran ? 1000 : 500);
  });

  it('rethrows the chunk error unchanged when the first chunk of a split call fails', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 1 ? { runThenHang: 600 } : undefined;
    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: items(1250) }));
    expect(error).not.toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_TIMEOUT', retrySafe: false, attempts: 1 });
    expect(inserts()).toEqual([500]);
  });

  it('with externalIds, a later chunk failure is retry-safe and re-running the import completes it', async () => {
    failSecondChunk({
      runThen: { status: 500, body: { name: 'InternalError', id: 'DATASETS_STORAGE_INTERNAL', detail: 'x' } },
    });
    const input = withExternalIds(items(1250));
    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toMatchObject({ savedItems: 500, totalItems: 1250, retrySafe: true });
    expect(error.message).toContain('Every item has an `externalId`, so re-running the whole import is safe.');

    backed.standin.fault = undefined;
    const result = await client().datasets.batchInsertItems({ datasetId: 'ds', items: input });
    expect(result).toHaveLength(1250);
    expect(new Set(result.map(item => item.id)).size).toBe(1250);
    expect(await stored()).toHaveLength(1250);
  });

  it('with externalIds, retries a chunk that committed without answering, and a re-run is a no-op', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2 ? { runThenHang: 600 } : undefined;
    const input = withExternalIds(items(1250));

    const result = await client().datasets.batchInsertItems({ datasetId: 'ds', items: input });
    expect(result).toHaveLength(1250);
    expect(inserts()).toEqual([500, 500, 500, 250]);
    expect(await version()).toBe(3);
    expect(await stored()).toHaveLength(1250);

    backed.standin.fault = undefined;
    const again = await client().datasets.batchInsertItems({ datasetId: 'ds', items: input });
    expect(again.map(item => item.id)).toEqual(result.map(item => item.id));
    expect(await version()).toBe(3);
  });

  it('deletes 1,250 items as 500 / 500 / 250, one dataset version each', async () => {
    const ids = (await backed.datasets.batchInsertItems({ datasetId: 'ds', items: items(1250) })).map(item => item.id);
    backed.standin.reset();

    await client().datasets.batchDeleteItems({ datasetId: 'ds', itemIds: ids });
    expect(deletes()).toEqual([500, 500, 250]);
    expect(await version()).toBe(4);
    expect(await stored()).toHaveLength(0);
  });

  it('reports how many items were deleted when a later chunk fails', async () => {
    const ids = (await backed.datasets.batchInsertItems({ datasetId: 'ds', items: items(1250) })).map(item => item.id);
    backed.standin.reset();
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchDeleteItems' && attempt === 2
        ? { respond: { status: 502, text: 'Bad Gateway' } }
        : undefined;

    const error = await partial(client().datasets.batchDeleteItems({ datasetId: 'ds', itemIds: ids }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({
      operation: 'datasets.batchDeleteItems',
      savedItems: 500,
      totalItems: 1250,
      retrySafe: false,
    });
    expect(error.message).toContain(
      'Processed the deletes of the first 500 of 1,250 items. The rest may or may not be deleted:',
    );
    expect(deletes()).toEqual([500, 500]);
    expect((await stored()).map(item => item.id).sort()).toEqual(ids.slice(500).sort());
  });
});

describe.each(BACKINGS)('paged reads (%s)', name => {
  let backed: Backed;
  beforeAll(async () => {
    backed = await startBacked(name);
  });
  afterAll(() => backed.close());
  beforeEach(() => backed.clear());

  const all = { page: 0, perPage: false } as const;
  const createDatasets = async (count: number) => {
    for (let i = 0; i < count; i++) await backed.datasets.createDataset({ name: `ds ${i}` });
  };

  it('reads every row of a `perPage: false` list in bounded pages, as one unbounded call returns them', async () => {
    const { datasets: store, experiments: experimentStore } = backed;
    await createDatasets(6);
    await store.createDataset({ id: 'ds', name: 'ds' });
    // 7 versions of 2 items each
    for (let i = 0; i < 7; i++) {
      await store.batchInsertItems({ datasetId: 'ds', items: [{ input: `${i}a` }, { input: `${i}b` }] });
    }
    const experimentIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const experiment = await experimentStore.createExperiment({
        datasetId: 'ds',
        datasetVersion: 7,
        targetType: 'agent',
        targetId: 'a',
        totalItems: 7,
      });
      experimentIds.push(experiment.id);
    }
    for (let i = 0; i < 7; i++) {
      const at = new Date(Date.UTC(2025, 0, 1, 0, 0, i % 3));
      await experimentStore.addExperimentResult({
        experimentId: experimentIds[0]!,
        itemId: `item-${i}`,
        itemDatasetVersion: 7,
        input: i,
        output: i,
        groundTruth: null,
        error: null,
        startedAt: at,
        completedAt: at,
        retryCount: 0,
      });
    }
    backed.standin.reset();
    backed.standin.maxRows = 4;
    const { datasets, experiments } = backed.client({ pageSize: 3 });

    expect(await datasets.listDatasets({ pagination: all })).toEqual(await store.listDatasets({ pagination: all }));
    expect(await datasets.listItems({ datasetId: 'ds', pagination: all })).toEqual(
      await store.listItems({ datasetId: 'ds', pagination: all }),
    );
    expect(await datasets.listDatasetVersions({ datasetId: 'ds', pagination: all })).toEqual(
      await store.listDatasetVersions({ datasetId: 'ds', pagination: all }),
    );
    expect(await datasets.getItemsByVersion({ datasetId: 'ds', version: 5 })).toEqual(
      (await store.listItems({ datasetId: 'ds', version: 5, pagination: all })).items,
    );
    expect(await experiments.listExperiments({ pagination: all })).toEqual(
      await experimentStore.listExperiments({ pagination: all }),
    );
    expect(await experiments.listExperimentResults({ experimentId: experimentIds[0]!, pagination: all })).toEqual(
      await experimentStore.listExperimentResults({ experimentId: experimentIds[0]!, pagination: all }),
    );

    // Every request read one page of at most 3 rows.
    const pageSizes = backed.standin.requests.map(
      r => (JSON.parse(r.body) as { args: [{ pagination?: { perPage?: unknown } }] }).args[0].pagination?.perPage,
    );
    expect(new Set(pageSizes)).toEqual(new Set([3, undefined]));
    expect(backed.standin.requests.map(r => r.op)).not.toContain('datasets.getItemsByVersion');
  });

  it('reads a list that fits in one page with one request', async () => {
    await createDatasets(2);
    await backed.datasets.createDataset({ id: 'ds', name: 'ds' });
    await backed.datasets.batchInsertItems({ datasetId: 'ds', items: [{ input: 'a' }, { input: 'b' }] });
    backed.standin.reset();
    const { datasets } = backed.client({ pageSize: 3 });

    expect(await datasets.listDatasets({ pagination: all })).toEqual(
      await backed.datasets.listDatasets({ pagination: all }),
    );
    expect(await datasets.listItems({ datasetId: 'ds', pagination: all })).toEqual(
      await backed.datasets.listItems({ datasetId: 'ds', pagination: all }),
    );
    expect(backed.standin.requests.map(r => r.op)).toEqual(['datasets.listDatasets', 'datasets.listItems']);
  });

  it('reads each row once, in the order asked for, when rows are written between pages', async () => {
    await createDatasets(6);
    const before = (await backed.datasets.listDatasets({ pagination: all })).datasets;
    const oldest = before.at(-1)!;
    let pages = 0;
    const { datasets } = backed.client({
      pageSize: 2,
      // Between two pages of the read (after the first request, which finds the list too long for one page):
      // a new dataset, and an edit that moves the oldest one to the top of `updatedAt DESC`.
      fetch: async (url, init) => {
        if (String(url).endsWith('datasets.listDatasets') && ++pages === 3) {
          await backed.datasets.createDataset({ name: 'new' });
          await backed.datasets.updateDataset({ id: oldest.id, description: 'edited' });
        }
        return fetch(url, init);
      },
    });

    const query = { pagination: all, orderBy: { field: 'updatedAt', direction: 'DESC' } } as const;
    const { datasets: listed } = await datasets.listDatasets(query);
    // Every row the store holds after both writes, once, newest edit first.
    const stored = (await backed.datasets.listDatasets(query)).datasets;
    expect(listed.map(dataset => dataset.id).sort()).toEqual(stored.map(dataset => dataset.id).sort());
    expect(listed).toHaveLength(before.length + 1);
    const edited = listed.map(dataset => dataset.updatedAt.getTime());
    expect(edited).toEqual([...edited].sort((a, b) => b - a));
  });
});
