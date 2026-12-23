// How `batchInsertItems` is split, and what a failed chunk leaves behind.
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

describe.each(BACKINGS)('chunked batchInsertItems (%s)', name => {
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
});
