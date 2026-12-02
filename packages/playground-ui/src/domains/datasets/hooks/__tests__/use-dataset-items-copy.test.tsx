// @vitest-environment jsdom
import type { DatasetItem, DatasetRecord, MastraClient } from '@mastra/client-js';
import { act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { buildDataset, buildDatasetItem } from '../../components/__tests__/fixtures/datasets';
import type { DatasetCopyProgress } from '../../utils/dataset-item-copy';
import { useDatasetItemsCopy } from '../use-dataset-items-copy';
import { server } from '@/test/msw-server';
import { renderHookWithProviders, TEST_BASE_URL } from '@/test/render';

type ListItemsResponse = Awaited<ReturnType<MastraClient['listDatasetItems']>>;

const sourceItems: DatasetItem[] = [
  { ...buildDatasetItem({ id: 'a', datasetId: 'source', input: 'first' }), metadata: { tag: 'x' } },
  { ...buildDatasetItem({ id: 'b', datasetId: 'source', input: 'second' }), groundTruth: 'answer' },
];

/** Serves the source's items one per page, a created dataset, and records the copies. */
function serveCopy(created: DatasetRecord = buildDataset({ id: 'copy', name: 'Copy' })) {
  const createdWith: unknown[] = [];
  const added: Array<{ datasetId: string; body: unknown }> = [];
  server.use(
    http.get(`${TEST_BASE_URL}/api/datasets/source/items`, ({ request }) => {
      const page = Number(new URL(request.url).searchParams.get('page') ?? 0);
      const response: ListItemsResponse = {
        items: sourceItems.slice(page, page + 1),
        pagination: { total: sourceItems.length, page, perPage: 1, hasMore: page + 1 < sourceItems.length },
      };
      return HttpResponse.json(response);
    }),
    http.post(`${TEST_BASE_URL}/api/datasets`, async ({ request }) => {
      createdWith.push(await request.json());
      return HttpResponse.json(created);
    }),
    http.post(`${TEST_BASE_URL}/api/datasets/:datasetId/items`, async ({ params, request }) => {
      added.push({ datasetId: String(params.datasetId), body: await request.json() });
      return HttpResponse.json(buildDatasetItem({ datasetId: String(params.datasetId) }));
    }),
  );
  return { createdWith, added };
}

describe('useDatasetItemsCopy', () => {
  describe('when items are copied to an existing dataset', () => {
    it('adds a copy of each, reporting the progress', async () => {
      const { added } = serveCopy();
      const progress = vi.fn<(progress: DatasetCopyProgress) => void>();
      const { result } = renderHookWithProviders(() => useDatasetItemsCopy());

      await act(() => result.current.copyItems('target', sourceItems, progress));

      expect(added.map(copy => copy.datasetId)).toEqual(['target', 'target']);
      expect(added[0]?.body).toMatchObject({ input: 'first', metadata: { tag: 'x' } });
      expect(progress).toHaveBeenLastCalledWith({ phase: 'copying', current: 2, total: 2 });
    });
  });

  describe('when a dataset is created from items', () => {
    it('creates it, then copies the items into it', async () => {
      const { createdWith, added } = serveCopy();
      const { result } = renderHookWithProviders(() => useDatasetItemsCopy());

      const created = await act(() => result.current.createFromItems({ name: 'Copy' }, sourceItems, vi.fn()));

      expect(created.id).toBe('copy');
      expect(createdWith).toEqual([{ name: 'Copy' }]);
      expect(added.map(copy => copy.datasetId)).toEqual(['copy', 'copy']);
    });
  });

  describe('when a dataset is duplicated', () => {
    it('lists every page of the source, creates the copy for the same target, and copies the items', async () => {
      const { createdWith, added } = serveCopy();
      const progress = vi.fn<(progress: DatasetCopyProgress) => void>();
      const { result } = renderHookWithProviders(() => useDatasetItemsCopy());

      await act(() =>
        result.current.duplicate(
          { id: 'source', targetType: 'agent' },
          { name: 'Copy', description: 'Mine' },
          progress,
        ),
      );

      expect(createdWith).toEqual([{ name: 'Copy', description: 'Mine', targetType: 'agent' }]);
      expect(added.map(copy => copy.body)).toEqual([
        expect.objectContaining({ input: 'first' }),
        expect.objectContaining({ input: 'second', groundTruth: 'answer' }),
      ]);
      expect(progress).toHaveBeenCalledWith({ phase: 'listing', current: 2, total: 2 });
    });
  });
});
