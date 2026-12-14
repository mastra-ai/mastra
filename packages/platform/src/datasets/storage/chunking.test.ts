// How `batchInsertItems` is split, and what a failed chunk leaves behind.
import { DatasetItemIdentityConflictError } from '@mastra/core/storage';
import type { DatasetItemPayload } from '@mastra/core/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BACKINGS, startBacked } from './__tests__/setup';
import type { Backed } from './__tests__/setup';
import { PlatformDatasetsStorageBatchError } from '.';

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

  it('reports what was saved when a middle chunk certainly fails', async () => {
    await backed.datasets.batchInsertItems({ datasetId: 'ds', items: [{ externalId: 'taken', input: 'first' }] });
    backed.standin.reset();
    const input = items(1250);
    input[700] = { externalId: 'taken', input: 'different' };

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_BATCH_PARTIAL',
      previousVersion: 1,
      savedVersions: [2],
      failedChunk: { start: 500, end: 1000 },
      failedChunkOutcome: 'not_saved',
      notSentFrom: 1000,
      // Chunk 0 is saved, so repeating the whole call would duplicate it.
      retrySafe: false,
    });
    expect(error.savedItems.map(item => item.input)).toEqual(input.slice(0, 500).map(item => item.input));
    expect(error.cause).toBeInstanceOf(DatasetItemIdentityConflictError);
    expect((error.cause as DatasetItemIdentityConflictError).conflicts[0]!.index).toBe(700);
    expect(inserts()).toEqual([500, 500]);
    expect(await stored()).toHaveLength(501);
    expect(error.message).toContain('Saved 500 of 1,250 items (dataset version 2).');
    expect(error.message).toContain("Items 500–999 weren't saved");
    expect(error.message).toContain("Items 1,000–1,249 weren't sent.");
    expect(error.message).toContain(
      'Resume from item 500. If every item had an `externalId`, re-running the whole import is also safe.',
    );
  });

  // The documented recovery for items without externalId when a chunk's outcome is unknown: check the version
  // before importing anything else, then import the items that were never sent. A version past the last saved
  // one confirms the chunk was saved; an unchanged one doesn't confirm it wasn't, so the chunk is left alone.
  async function resume(error: PlatformDatasetsStorageBatchError, input: DatasetItemPayload[]) {
    const lastSaved = error.savedVersions.at(-1) ?? error.previousVersion ?? 0;
    const chunkSaved = (await version()) > lastSaved;
    const notSent = input.slice(error.notSentFrom);
    if (notSent.length) await client().datasets.batchInsertItems({ datasetId: 'ds', items: notSent });
    return chunkSaved;
  }

  it('reports an unknown outcome when a middle chunk committed but never answered, and resumes without duplicates', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2 ? { runThenHang: 1500 } : undefined;
    const input = items(1250);

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toMatchObject({
      savedVersions: [1],
      failedChunk: { start: 500, end: 1000 },
      failedChunkOutcome: 'unknown',
      notSentFrom: 1000,
      retrySafe: false,
    });
    expect(error.cause).toMatchObject({ id: 'DATASETS_STORAGE_TIMEOUT' });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(2);
    expect(inserts()).toEqual([500, 500]);
    expect(await stored()).toHaveLength(1000);
    expect(await version()).toBe(2);
    expect(error.message).toContain('Saved 500 of 1,250 items (dataset version 1).');
    expect(error.message).toContain("Items 500–999: the Platform's answer didn't say whether they were saved");
    expect(error.message).toContain("Items 1,000–1,249 weren't sent.");
    expect(error.message).toContain(
      "Re-running the same import is safe only if every item had an `externalId`. Otherwise items 500–999 may still be saved after this error: importing them again can duplicate them unless the dataset's version shows they were saved.",
    );

    backed.standin.fault = undefined;
    expect(await resume(error, input)).toBe(true);
    const final = await stored();
    expect(final).toHaveLength(1250);
    expect(new Set(final.map(item => item.input)).size).toBe(1250);
  });

  // An answer that can't be used doesn't say whether the chunk ran; reporting it as not saved made a resume
  // duplicate it, and a `null` result crashed with a TypeError.
  it.each([
    ["a body that isn't JSON", { status: 200, text: '<html>ok</html>' }],
    ['a body without `result`', { status: 200, body: {} }],
    ['`result: null`', { status: 200, body: { result: null } }],
    ['fewer items than were sent', { status: 200, body: { result: [] } }],
  ])('reports an unknown outcome when a committed middle chunk answers 200 with %s', async (_, response) => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2 ? { runThen: response } : undefined;
    const input = items(1250);

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageBatchError);
    expect(error).toMatchObject({
      failedChunk: { start: 500, end: 1000 },
      failedChunkOutcome: 'unknown',
      retrySafe: false,
    });
    expect(error.cause).toMatchObject({ id: 'DATASETS_STORAGE_HTTP_ERROR', status: 200, retrySafe: false });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(2);
    expect(await stored()).toHaveLength(1000);

    backed.standin.fault = undefined;
    expect(await resume(error, input)).toBe(true);
    const final = await stored();
    expect(final).toHaveLength(1250);
    expect(new Set(final.map(item => item.input)).size).toBe(1250);
  });

  // The Platform's catch-all 500 may come after a commit; it isn't retried, and isn't reported as not saved.
  it('reports an unknown outcome when a middle chunk answers a generic internal error, sent once', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2
        ? {
            respond: {
              status: 500,
              body: { name: 'InternalError', id: 'DATASETS_STORAGE_INTERNAL', detail: 'Internal Server Error' },
            },
          }
        : undefined;
    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: items(1250) }));
    expect(error).toMatchObject({ failedChunkOutcome: 'unknown', retrySafe: false });
    expect(error.cause).toMatchObject({ id: 'DATASETS_STORAGE_INTERNAL', attempts: 1 });
    expect(inserts()).toEqual([500, 500]);
  });

  it('keeps the outcome unknown when a retried externalId chunk then fails definitely', async () => {
    // Attempt 2 commits and hangs; the retry gets a 429 whose Retry-After is past the budget.
    backed.standin.fault = (op, attempt) =>
      op !== 'datasets.batchInsertItems'
        ? undefined
        : attempt === 2
          ? { runThenHang: 1500 }
          : attempt === 3
            ? { respond: { status: 429, body: { detail: 'slow down' }, headers: { 'retry-after': '60' } } }
            : undefined;
    const input = withExternalIds(items(1250));

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toMatchObject({ failedChunkOutcome: 'unknown', retrySafe: false });
    expect(error.cause).toMatchObject({
      id: 'DATASETS_STORAGE_HTTP_ERROR',
      status: 429,
      retrySafe: false,
      attempts: 2,
    });
    expect(await stored()).toHaveLength(1000);

    // With externalIds, re-running the same import is the documented recovery.
    backed.standin.fault = undefined;
    await client().datasets.batchInsertItems({ datasetId: 'ds', items: input });
    expect(await stored()).toHaveLength(1250);
  });

  it('reports an unknown outcome for a 502 before the chunk ran, and leaves the unconfirmed chunk out of the resume', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2
        ? { respond: { status: 502, text: 'Bad Gateway' } }
        : undefined;
    const input = items(1250);

    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: input }));
    expect(error).toMatchObject({ failedChunkOutcome: 'unknown', savedVersions: [1], retrySafe: false });
    expect(await stored()).toHaveLength(500);

    // The version didn't move, which doesn't prove the chunk wasn't saved: only the never-sent items go out.
    backed.standin.fault = undefined;
    expect(await resume(error, input)).toBe(false);
    const final = await stored();
    expect(final.map(item => item.input).sort()).toEqual(
      [...input.slice(0, 500), ...input.slice(1000)].map(item => item.input).sort(),
    );
  });

  it('reports an unknown outcome in the first chunk of a split call as partial, with nothing saved', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 1
        ? { respond: { status: 504, text: 'Gateway Timeout' } }
        : undefined;
    const error = await partial(client().datasets.batchInsertItems({ datasetId: 'ds', items: items(600) }));
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_BATCH_PARTIAL',
      savedItems: [],
      savedVersions: [],
      previousVersion: 0,
      failedChunk: { start: 0, end: 500 },
      failedChunkOutcome: 'unknown',
    });
  });

  it('with externalIds, retries a chunk that committed without answering, and a re-run is a no-op', async () => {
    backed.standin.fault = (op, attempt) =>
      op === 'datasets.batchInsertItems' && attempt === 2 ? { runThenHang: 1500 } : undefined;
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
